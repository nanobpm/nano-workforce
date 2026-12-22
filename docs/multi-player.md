# Multi-player Nano Workforce: users from engine identity

Issue: https://github.com/nanobpm/nano-workforce/issues/1189

nwf runs inside the nano engine's Urban runtime, which verifies every request against the engine's
OIDC issuer and hands each operation a `caller` (`user`, `client`, or `anonymous`). nwf uses it to
know **who** did what and **who may** do what. With auth disabled every caller is anonymous and nwf
behaves exactly as before: one operator, no checks, attribution `"operator"`.

## Who is recorded

| Action | Recorded as | Where it shows |
| --- | --- | --- |
| Submit a feature, epic, epic set, convergence loop, or issue sequence | `submittedBy` — the username (user) or client id (machine) | `GET /run` (`nwf show`), `/status` PR rows, `/lineage` threads |
| Answer an escalation | `answeredBy` — the username or client id | the attribution ledger (`task_completions.actor_id`), history |

The request body's `operator` field on the escalation-answer door is deprecated and ignored: the
answerer is the verified caller. Submitters are stored in `run_submitters` (migration 287).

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
  clients (workers) are authorized by their engine role instead.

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
