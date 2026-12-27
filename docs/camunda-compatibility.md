# Camunda compatibility: multi-player identity

Issue: https://github.com/nanobpm/nano-workforce/issues/1944 (part of
https://github.com/nanobpm/nano-workforce/issues/1189)

nwf follows the Camunda 8 identity model where it can: the verified caller is a user or an OIDC
client, an escalation is a user task with an assignee and candidate groups, and a refusal is a
`403` problem body worded like Camunda's (`Insufficient permissions to perform operation
'UPDATE_USER_TASK' …`). This page lists where it deviates, so a team moving between Camunda and
nano knows what to expect. The behaviour itself is described in [multi-player.md](multi-player.md).

| Area | Camunda 8 | nwf |
| --- | --- | --- |
| Who may complete a user task | The engine authorizes `UPDATE_USER_TASK` on the process definition; Tasklist adds assignee / candidate checks. | nwf checks, before it calls the engine: the assignee, a member of the candidate group, or an operator role (`NANO_WORKFORCE_OPERATOR_ROLES`). The engine's own assignment is not yet the authority (https://github.com/nanobpm/nano-workforce/issues/1910), so a client completing a task directly through the engine API bypasses the check. |
| Source of task ownership | The user task's `assignee` / `candidateGroups` as the engine stores them. | The process variables `escalationAssignee` / `escalationCandidateGroup`, seeded at submit and read from the task's process instance. An unreadable (truncated) value refuses everyone but operators instead of falling back to `operators`. They feed the same FEEL that sets the engine assignment, so the two agree. |
| Candidate groups | OIDC groups or Camunda identity groups and roles. | Matched against the caller's roles and groups; the group per repo comes from `NANO_WORKFORCE_REPO_GROUPS`, default `operators`. |
| Operator / admin | Authorizations per resource type and permission. | A single operator role list gates the operator commands (acknowledge, cancel, incident retry, lock release, delivery-graph dispatch). There are no per-resource authorizations. |
| Repository access | No repository resource. | Submit and cancel also require GitHub write access to the repository, checked by the caller's GitHub login claim, cached and fail-closed. |
| Machine clients | A client is authorized by its own authorizations. | A client passes the completion check as an operator or a candidate-group member, matched on its roles and groups. nwf does not check the client's engine permissions per operation, because it calls the engine with shared credentials (https://github.com/nanobpm/nano-workforce/issues/1910), so do not rely on engine authorizations as a boundary. Its answers are recorded as `agent` completions (reversible, agent policy), never as a human. Clients are never assignees. |
| Attribution | The engine's audit log records the authenticated principal. | nwf records the verified principal in its own ledger (`task_completions.actor_id`, `run_submitters`). Body fields such as `operator` and `agentId` are ignored when auth is on. |
| Credentials | Calls run with the caller's token. | nwf calls the engine and GitHub with its own credentials, not the caller's (https://github.com/nanobpm/nano-workforce/issues/1910). |
| Auth disabled | Authorization can be disabled; requests still carry an identity when one is presented. | Every caller is anonymous: no checks, attribution `operator`. |
| Message-started runs | A correlation is authorized against the correlating principal. | Runs started by MCP message correlation carry no caller, record no submitter and stay with `operators`. |

The two-user path (A submits, B is refused, A answers and is recorded) is covered end to end on
the real processes by `app/multiPlayerE2e.test.ts`.
