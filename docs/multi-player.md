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

## Declared agent id

Issue: https://github.com/nanobpm/nano-workforce/issues/2024

Several agents often drive nwf for one operator. With auth disabled they all look the same, and on
GitHub every action comes from the operator's account. An agent can say which agent it is with the
optional request header:

```
X-Nano-Agent-Id: nano-coder:release-steward
```

- **Format.** 1 to 128 characters from `[A-Za-z0-9._:/@-]`. An invalid value is ignored with a log
  warning; it never fails the request. Parsed only by `app/declaredAgent.ts`.
- **A claim, not a credential.** Anyone can send any value, so it can be forged. It never affects
  authorization, operator checks, escalation ownership or whether an acceptance counts: a header
  naming an operator or the steward gets exactly the same `403` as no header.
- **Its own field.** It is stored and returned as `declaredAgent` and never fills or overrides
  `submittedBy` or `answeredBy`. With auth off a submit shows `declaredAgent` while `submittedBy`
  stays null; with auth on both are recorded.

| Action | Stored in | Where it shows |
| --- | --- | --- |
| Submit a feature, epic, epic set, convergence loop, issue sequence, or adopt a PR | `run_submitters.declared_agent`, next to the submitter | `GET /run` (`nwf show`), `/status` PR rows, `/lineage` threads, `prs history` |
| Answer an escalation (task inbox, agent-complete, accept-assessment) | `task_completions.declared_agent`; agent-complete keeps the body's `agentId` as the recorded id | the Lineage page's "Declared agents" grid |
| Cancel, cancel-pr, acknowledge, incident retry | `operator_actions.declared_agent`, with the verified actor | `prs history` (`operatorActions`), the "Declared agents" grid |

An `alreadyRunning` start keeps the original value, and two concurrent identical starts that differ
only in this header start one run: the first request's value wins. Surfaces label it
"agent (declared)".

GitHub comments nwf posts because of such a request (the accept-assessment marker comment, the
agent scope-decision note) add a line naming the declared agent, inside a code span so it cannot
inject markdown or mention anyone. Existing markers are unchanged. **GitHub still shows the shared
operator account** as the author; the line is the only per-agent attribution there.

**Accepting an assessment.** `app/humanAssessment.ts` attributes a trusted account's plain
`nano-assessment: accept <sha>` comment to that human, even when an agent using the account posted
it. Agents should accept through the API door (`POST /app/api/actions/accept-assessment`, sending
`X-Nano-Agent-Id`), where the agent is recorded, and not by posting the raw comment. Which
acceptances count is unchanged.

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
## Camunda compatibility

How this model differs from Camunda 8 identity and authorization is listed in
[camunda-compatibility.md](camunda-compatibility.md).

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `NANO_WORKFORCE_OPERATOR_ROLES` | `operator` | Comma-separated roles or groups that may run operator commands. |
| `NANO_WORKFORCE_REPO_GROUPS` | unset | JSON map of `owner/repo` or `owner/*` → candidate group, e.g. `{"acme/api":"acme:api-team","acme/*":"acme:eng"}`. An exact repo wins over `owner/*`; unmapped repos use `operators`. |
| `NANO_WORKFORCE_REPO_ACCESS_TTL_MS` | `300000` | How long a GitHub write-access answer is cached. |

Workers should run as OIDC clients holding a worker role, not as an operator.

### Bearer tokens need an API audience

Machine callers (workers, scripts, MCP clients) that send an OIDC bearer token need Urban's API
audience configured. Since `@nanobpm/urban` 1.0 there is no default: without it every bearer request
is a `401`, while browser sign-in keeps working. When auth is enabled, before upgrading:

1. Register an API audience at the issuer that is **not** the app's own client id. In Dex, add a
   client such as `nwf-api` whose `trustedPeers` lists the machine clients.
2. Have the machine clients request it (Dex: the scope `audience:server:client_id:nwf-api`).
3. Set `URBAN_OIDC_AUDIENCE=nwf-api` (or `security.providers[].audience`), and remove the client id
   from any existing audience list: a list containing it also disables bearer access.

With auth disabled (the default) nothing changes.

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
