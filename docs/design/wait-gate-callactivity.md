# Compiling `wait` nodes as a `callActivity` into `wait-gate` — design blockers

Part of https://github.com/nanobpm/nano-workforce/issues/1812.

The compiler (`waitBodyLines`, `app/deliveryGraphCompiler.ts`) inlines a per-node wait body whose
element ids are all derived from the node element (`<el>_probeLoop`, `<el>_lastAttempt`,
`delivery-human-task__<el>__esc__wait`, `<esc>Vg`/`<esc>Vok`). Several runtime surfaces key on
those ids, so a shared callee (one fixed set of element ids for every wait) needs a contract decision
before it can be compiled into:

1. **Escalation identity.** `app/deliveryHuman.ts` parses the owning node out of the escalation
   *element id* (`delivery-human-task__<el>__esc__wait`); `escalationFormId`,
   `validateEscalationVariables` and the Tasks inbox all derive from it. In `wait-gate.bpmn` the
   escalation is the fixed `readiness-escalation`. Options: (a) carry the node identity as a
   variable (`nodeId`/`nodeElement`) and teach the escalation surfaces to prefer it for called
   instances; (b) keep the escalation in the caller (callActivity covers only the probe loop +
   last attempt, the caller keeps the per-node escalation/validation/re-arm).
2. **Per-node FEEL.** The value-resume validation gate, multi-emit ready-requires-bound-facts
   condition and the per-kind result lifts (`releasedTag`, `closingPr`) are generated per node.
   A generic callee must receive them as data (e.g. `requiredFacts` list, `resumable` flag) rather
   than as generated FEEL.
3. **Progress attribution.** `app/deliveryGraphProgress.ts` reads `<el>_probeLoop` /
   `<el>_lastAttempt` element instances in the run instance. A called child needs a
   `searchProcessInstances({ parentProcessInstanceKey, processDefinitionId: "wait-gate" })` read,
   mapped back to the node via the calling element instance.

Option (b) keeps escalation identity unchanged and limits the cross-instance read to the probe
scopes; option (a) moves the whole gate into the cell, as the issue describes.

## Decision: option (b)

The operator chose option (b). A compiled `wait` node's `<el>_probeLoop` is now a `callActivity` into
the shared `resources/processes/wait-probe.bpmn` cell (poll loop, `=probeTimeout` bound, boundary
last attempt). The caller keeps the per-node `_lastGw` routing, escalation element, validation gate
and re-arm, so `deliveryHuman`, `escalationFormId`, `validateEscalationVariables` and the Tasks inbox
are unchanged. The #878 ready-requires-bound-facts check reaches the cell as data (`requiredFacts`),
and progress reads the `wait-probe` children by `parentProcessInstanceKey`, mapped back to the node by
their `nodeElement` variable. Runs compiled before this change still inline the body and keep
projecting as before.
