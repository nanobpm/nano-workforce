# Compiling `agent` nodes as a `callActivity` into `implement-cell` — design blockers

Part of https://github.com/nanobpm/nano-workforce/issues/1814. Follows the `wait` precedent
(`docs/design/wait-gate-callactivity.md`, https://github.com/nanobpm/nano-workforce/pull/1839).

The compiler (`serviceBodyLines`, `app/deliveryGraphCompiler.ts`) inlines a per-node agent body:
`<el>_lock` (repo lock) → `<el>_slaArm` → `<el>_work` (agent task + serial work-SLA check loop +
queue-wait capacity alert) → `<el>_slaBe` boundary → `<el>_cf` friction capture → producer-contract
gate → PR reconcile → enrollment, with per-node timeout/contract escalations and a shared Retry reset.
`implement-cell.bpmn` has a different shape (slice branch, prerequisite park, reconcile-from-GitHub,
`record-*` ledger tasks) keyed to a feature/plan slice. Before a shared callee can host the agent body,
these per-node contracts need a decision:

1. **Static per-node task identity.** The agent task's `zeebe:taskDefinition type` is the node's
   `agent.jobType` and its `zeebe:taskHeaders` carry the per-node repo spec (`AGENT_REPO_SPEC_HEADER`:
   `{nodeId, repository, baseBranch}`). No process in this repo uses a FEEL job type, and headers are
   static. A single callee needs either an engine-supported `type="=jobType"` + variable-driven repo
   spec (harness change), or one callee per job type.
2. **Escalation identity.** The timeout (`…__esc`), contract (`…__contract`) and queue-capacity
   (`…__esc__queue`) escalations are parsed by element id in `app/deliveryHuman.ts`,
   `app/deliveryGraphProgress.ts` and the Tasks inbox. `implement-cell` escalates through its fixed
   `escalate` call into `human-escalation`.
3. **Per-node FEEL.** The producer-contract proceed condition, emit result outputs
   (`agentResultOutputLines`) and resume validation gates are generated per node from its emits.
4. **Progress / transcript attribution.** Progress and the AgentInstance transcript read the
   `<el>_task`/`<el>_work` element instances in the run instance; a child needs a cross-instance read
   (as done for `wait-probe`).

## Options

- **(a)** Move the whole agent body into a generalised `implement-cell` (as the issue says): needs (1)
  solved engine/harness-side, node identity carried as variables for (2), emits as data for (3).
- **(b)** Mirror the wait decision: a slim `agent-work` cell holding only `<el>_work` (agent job +
  SLA-check loop), caller keeps lock, contract gate, escalations, reconcile and enrollment. Still
  blocked on (1) and on where the queue-capacity alert lives.
