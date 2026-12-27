// Issue #1189: caller identity → attribution, the operator gate, escalation ownership, and the cached
// GitHub write-access check. Auth disabled (the anonymous caller) must stay the unchanged single operator.
import { test } from "node:test";
import { ANONYMOUS_CALLER, type Caller } from "@nanobpm/urban/runtime";
import { assert, assertEquals } from "#test-assert";
import {
  admitSubmitter,
  attributionOf,
  callerFingerprint,
  candidateGroupFor,
  escalationOwnership,
  mayCompleteTask,
  operatorRoles,
  RepoAccessChecker,
  requireOperator,
  taskOwnership,
} from "./identity.ts";

function user(username: string, opts: { roles?: string[]; groups?: string[]; login?: string } = {}): Caller {
  return { kind: "user", username, login: opts.login, roles: opts.roles ?? [], groups: opts.groups ?? [], claims: {} };
}
const worker: Caller = { kind: "client", clientId: "nwf-worker", roles: ["worker"], groups: [], claims: {} };
const env = { NANO_WORKFORCE_REPO_GROUPS: JSON.stringify({ "acme/api": "acme:api-team", "acme/*": "acme:everyone" }) };

test("attribution: the username, the client id, or the single operator with auth off", () => {
  assertEquals(attributionOf(user("alice")), "alice");
  assertEquals(attributionOf(worker), "nwf-worker");
  assertEquals(attributionOf(ANONYMOUS_CALLER), "operator");
  assertEquals(attributionOf(undefined), "operator");
});

test("operator gate: anonymous passes; a verified caller needs a configured operator role or group", () => {
  assert(requireOperator(ANONYMOUS_CALLER).ok);
  assert(requireOperator(user("ops", { roles: ["operator"] }), {}).ok);
  assert(requireOperator(user("ops", { groups: ["acme:sre"] }), { NANO_WORKFORCE_OPERATOR_ROLES: "admin, acme:sre" }).ok);
  const denied = requireOperator(user("bob"), {});
  assert(!denied.ok && denied.status === 403 && denied.body.title === "FORBIDDEN");
  assert(!requireOperator(worker, {}).ok, "a worker client is not an operator");
});

test("candidate group: exact repo, then owner/*, else operators; malformed config → operators", () => {
  assertEquals(candidateGroupFor("acme/api", env), "acme:api-team");
  assertEquals(candidateGroupFor("ACME/Web", env), "acme:everyone");
  assertEquals(candidateGroupFor("other/x", env), "operators");
  assertEquals(candidateGroupFor("acme/api", { NANO_WORKFORCE_REPO_GROUPS: "{not json" }), "operators");
  assertEquals(candidateGroupFor("acme/api", {}), "operators");
});

test("escalation ownership: the user submitter is the assignee; a client or anonymous leaves it unassigned", () => {
  assertEquals(escalationOwnership(user("alice"), "acme/api", env), {
    submittedBy: "alice",
    escalationAssignee: "alice",
    escalationCandidateGroup: "acme:api-team",
    authorizedRepos: ["acme/api"],
  });
  assertEquals(escalationOwnership(worker, "acme/api", env).escalationAssignee, null);
  assertEquals(escalationOwnership(worker, "acme/api", env).submittedBy, "nwf-worker");
  assertEquals(escalationOwnership(ANONYMOUS_CALLER, "acme/api", {}), {
    submittedBy: null,
    escalationAssignee: null,
    escalationCandidateGroup: "operators",
  });
});

test("task completion: assignee, candidate-group member, or operator; others 403; anonymous unchanged", () => {
  const task = taskOwnership({ escalationAssignee: "alice", escalationCandidateGroup: "acme:api-team" });
  assert(mayCompleteTask(user("alice"), task, {}).ok, "the assignee");
  assert(mayCompleteTask(user("carol", { groups: ["acme:api-team"] }), task, {}).ok, "a candidate");
  assert(mayCompleteTask(user("ops", { roles: ["operator"] }), task, {}).ok, "an operator");
  const bob = mayCompleteTask(user("bob"), task, {});
  assert(!bob.ok && bob.status === 403, "a stranger is refused");
  assert(mayCompleteTask(ANONYMOUS_CALLER, task, {}).ok, "auth off: the single operator");
  // A pre-#1189 escalation (no ownership vars) is offered to `operators`.
  assertEquals(taskOwnership({}), { assignee: null, candidateGroups: ["operators"] });
  assert(mayCompleteTask(user("dave", { groups: ["operators"] }), taskOwnership({}), {}).ok);
});

test("task completion: a client whose id equals the assignee's username is NOT the assignee (separate namespaces)", () => {
  const task = taskOwnership({ escalationAssignee: "alice", escalationCandidateGroup: "acme:api-team" });
  const aliasClient: Caller = { kind: "client", clientId: "alice", roles: [], groups: [], claims: {} };
  const denied = mayCompleteTask(aliasClient, task, {});
  assert(!denied.ok && denied.status === 403, "a same-named client does not inherit the assignee");
  // A client still qualifies through the candidate-group / operator role checks.
  const teamClient: Caller = { kind: "client", clientId: "alice", roles: ["acme:api-team"], groups: [], claims: {} };
  assert(mayCompleteTask(teamClient, task, {}).ok, "a candidate-group client");
  const opsClient: Caller = { kind: "client", clientId: "alice", roles: ["operator"], groups: [], claims: {} };
  assert(mayCompleteTask(opsClient, task, {}).ok, "an operator client");
});

test("repo write check: cached per repo+login, fail closed without caching, needs a GitHub login claim", async () => {
  let calls = 0;
  let now = 0;
  let level = "write";
  let fail = false;
  const checker = new RepoAccessChecker({
    ttlMs: 1000,
    now: () => now,
    reader: async () => {
      calls++;
      if (fail) throw new Error("gh down");
      return level;
    },
  });
  const alice = user("alice", { login: "alice-gh" });
  assert((await checker.check(alice, "acme/api")).ok);
  assert((await checker.check(alice, "ACME/api")).ok);
  assertEquals(calls, 1, "the second check is served from the cache");
  now = 2000;
  level = "read";
  const denied = await checker.check(alice, "acme/api");
  assert(!denied.ok && denied.status === 403, "read-only access is refused after the TTL");
  assertEquals(calls, 2);
  fail = true;
  assert(!(await checker.check(alice, "acme/web")).ok, "a failed lookup fails closed");
  fail = false;
  level = "admin";
  assert((await checker.check(alice, "acme/web")).ok, "a failure is not cached");
  assert(!(await checker.check(user("nologin"), "acme/api")).ok, "no GitHub login claim → refused");
  assert((await checker.check(ANONYMOUS_CALLER, "acme/api")).ok, "auth off → unchanged");
  assert((await checker.check(worker, "acme/api")).ok, "a machine client is authorized by its role");
  const admitted = await admitSubmitter(alice, "acme/web", checker);
  assert(admitted.ok && admitted.ownership.submittedBy === "alice");
});

test("coalescing key: different callers never share one admission; anonymous stays one key", () => {
  assert(callerFingerprint(user("alice")) !== callerFingerprint(user("bob")));
  assert(callerFingerprint(user("alice")) !== callerFingerprint(worker));
  assertEquals(callerFingerprint(ANONYMOUS_CALLER), null);
  assertEquals(callerFingerprint(undefined), null);
});

test("escalation ownership keys are process-owned: a completion cannot rewrite who may answer", async () => {
  const { reservedCompletionKeys } = await import("./agentCompletion.ts");
  assertEquals(reservedCompletionKeys({ submittedBy: "x", escalationAssignee: "x", escalationCandidateGroup: "g", ok: 1 }), [
    "submittedBy",
    "escalationAssignee",
    "escalationCandidateGroup",
  ]);
});

test("operator roles: a delimiter-only or blank setting falls back to the default role (never an empty, grant-all list)", () => {
  for (const v of [",", " , ,", " "]) {
    assertEquals(operatorRoles({ NANO_WORKFORCE_OPERATOR_ROLES: v }), ["operator"]);
    assertEquals(requireOperator(user("alice", { roles: [] }), { NANO_WORKFORCE_OPERATOR_ROLES: v }).ok, false);
  }
  assertEquals(operatorRoles({ NANO_WORKFORCE_OPERATOR_ROLES: "a, b" }), ["a", "b"]);
});
