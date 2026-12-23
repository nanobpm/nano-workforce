# Multi-player Nano Workforce: users from engine identity

Issue: https://github.com/nanobpm/nano-workforce/issues/1189

nwf runs inside the nano engine's Urban runtime, which verifies every request against the engine's
OIDC issuer and hands each operation a `caller` (`user`, `client`, or `anonymous`). nwf uses it to
know **who** did what and **who may** do what. With auth disabled every caller is anonymous and nwf
behaves exactly as before: one operator, no checks, attribution `"operator"`.

## Who is recorded

| Action | Recorded as | Where it shows |
| --- | --- | --- |
| Submit a feature, epic, epic set, convergence loop, issue sequence, or adopt an unmanaged PR | `submittedBy` — the username (user) or client id (machine) | `GET /run` (`nwf show`), `/status` PR rows, `/lineage` threads |
| Answer an escalation (task inbox, agent-complete, accept-assessment) | `answeredBy` — the username or client id; a machine client is recorded as an `agent` (reversible) and held to the agent policy, never as a human | the attribution ledger (`task_completions.actor_id`), history |

The request body's `operator` field on the escalation-answer door is deprecated and ignored: the
answerer is the verified caller (likewise `agentId` on agent-complete and `operator` on
accept-assessment when auth is on). Submitters are stored in `run_submitters` (migration 288), one row
per run kind and subject, with the run's process key. An epic set records only the epics it newly
starts (an `alreadyRunning` epic keeps its submitter), and an issue sequence's staged submitter moves
to the launched delivery run at dispatch. The poller's automatic PR adoption records no submitter.

## Who may do what

- **Escalations are user tasks owned by people.** Every submitted run seeds `escalationAssignee`
  (the submitting user; a machine client leaves it unassigned) and `escalationCandidateGroup` (the
  repo's team). Each escalation user task's `candidateGroups` is the one canonical expression
  `ESCALATION_CANDIDATE_GROUPS_FEEL` (`app/escalationAssignee.ts`): the repo's team, else
  `operators`. The assignee, a member of the candidate group, or an operator may answer; anyone else
  gets a `403`. Runs started before this change carry no ownership and stay with `operators`.
- **Operator-only commands** — acknowledge (done, epic, PR, bulk, delivery graph), cancel,
  cancel-pr, incident retry, repo-lock release, and delivery-graph dispatch — need a role (or group) in
  `NANO_WORKFORCE_OPERATOR_ROLES`.
- **Submit and cancel** additionally check that the user has write access to the repo on GitHub
  (Camunda has no "repo" resource). The answer is cached per repo and login for
  `NANO_WORKFORCE_REPO_ACCESS_TTL_MS`; a failed lookup fails closed and is not cached. Machine
  clients (workers) are authorized by their engine role instead. Cancel resolves the repositories
  from the run's tracked metadata — for a delivery-graph root, every step's repository — and refuses
  when that lookup fails.
- **Ownership is process-owned.** No completion may set `submittedBy`, `escalationAssignee` or
  `escalationCandidateGroup`, and the convergence loop's agent jobs snapshot and restore them, so an
  agent's result cannot change who may answer later escalations.

## Not enforced yet

Tracked in https://github.com/nanobpm/nano-workforce/issues/1910:

- **Engine task assignments.** nwf checks ownership against the task's seeded variables; the engine's
  own user-task assignee and candidate groups are not yet the authority, so a client that completes a
  task directly through the engine API bypasses nwf's check.
- **Caller-credential delegation and client role checks.** nwf acts on the engine and GitHub with its
  own credentials, not the caller's, and does not check a machine client's role per operation beyond
  the operator gate.
- **MCP message-start paths.** Runs started by MCP message correlation carry no caller identity, so
  they record no submitter and stay with `operators`.

## Known limits

These gaps are accepted while auth is disabled (the default, where behaviour is unchanged). They are
tracked in https://github.com/nanobpm/nano-workforce/issues/1940, which **must land before auth is
enabled on a multi-user deployment** — do not enable auth believing PR enrollment is covered:

- **Ownership is written after launch.** `startFeature` and `startPlan` persist the submitter only
  after the engine instance is created, so a crash before that write, or an internal launch that omits
  ownership, can leave attribution missing or stale.
- **No repository-authorization check at PR enrollment.** Contract-met agent results, escalation
  resumes, cancel, and repoless agent converge/merge enrollments are not checked against the
  repository authorized at dispatch.
- **Escalation answering may be operator-only with auth enabled.** The ownership gate reads owner
  variables that production task-search responses do not include, so it fails closed: until
  https://github.com/nanobpm/nano-workforce/issues/1910 lands (deciding from the engine's own task
  assignment), with auth enabled only operators may be able to answer escalations.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `NANO_WORKFORCE_OPERATOR_ROLES` | `operator` | Comma-separated roles or groups that may run operator commands. |
| `NANO_WORKFORCE_REPO_GROUPS` | unset | JSON map of `owner/repo` or `owner/*` → candidate group, e.g. `{"acme/api":"acme:api-team","acme/*":"acme:eng"}`. An exact repo wins over `owner/*`; unmapped repos use `operators`. |
| `NANO_WORKFORCE_REPO_ACCESS_TTL_MS` | `300000` | How long a GitHub write-access answer is cached. |

Workers should run as OIDC clients holding a worker role, not as an operator.

## The GitHub login claim

The write-access check needs the caller's **GitHub login**, which Urban reads from the token's
login claim (`caller.login`). A user token without it is refused for submit and cancel.

- **Dex** with the GitHub connector issues it out of the box; its `groups` claim also carries
  `org:team`, which fits `NANO_WORKFORCE_REPO_GROUPS` directly.
- **Keycloak** needs a protocol mapper that copies the GitHub identity provider's `login` into the
  token (an "Attribute Importer" on the GitHub IdP plus a "User Attribute" token mapper), and a
  group mapper if repo teams come from Keycloak groups.
  Urban reads `caller.login` from its configured `claims.login` claim, which **defaults to the
  username claim** (e.g. `preferred_username`). Set `claims.login` in the app's Urban auth config
  to the claim the mapper writes (e.g. `"claims": { "login": "login" }`); otherwise, when the
  Keycloak and GitHub usernames differ, the write-access check looks up the wrong GitHub account.
