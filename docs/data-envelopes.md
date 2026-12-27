# Data envelopes: background

Background for the rules summarised in AGENTS.md (moved from there, issue #1949).

Two different `nano:dataEnvelope` uses have different rules — don't conflate them:

- **Message payloads are scalar-only.** A `nano:dataEnvelope` that crosses the
  engine's message correlation supports only **scalar** `nano:extend` types
  (`string`, `integer`, `datetime`, `boolean`) — **not arrays**. When a message
  must carry a list (e.g. failing check names), join it to a scalar (e.g.
  `\n`-separated) in the publisher before it crosses the envelope, and split it on
  the far side if needed.
- **Worker job-I/O shapes support `list="true"` arrays.** A service task's
  `io.nanobpm.dataEnvelope.in`/`.out` shape is codegen/typing-only (no runtime
  filtering), so `nano:extend … list="true"` (scalar arrays, e.g. `dependsOn`)
  and `nano:reference … list="true"` (object arrays) are supported end-to-end and
  derive to `T[]` in the generated types (per #211 — e.g.
  `RecordPlanIn.tasks: RecordPlanTask[]`, `RecordWaveIn.waveResults`). Prefer
  deriving a worker's array inputs from the model this way over a hand-typed
  `interface In`; don't "fix" a modelled `list="true"` array back to a joined
  scalar.
- **A service-task/worker `dataEnvelope.in` field is read from PROCESS scope, not
  task-local `ioMapping`.** (This applies to service-task/worker job envelopes; a
  `dataEnvelope.in` on a **message subscription** — e.g. `CapsResolved` in
  `plan-fanout.bpmn` — is instead populated from the correlated **message
  payload**, so this gotcha does not apply there.) At runtime the engine populates
  each declared `.in` field *by name* from the process variables in scope — a
  `<zeebe:ioMapping>` input that synthesises a **new** name with no backing process
  variable is silently ignored, so the field arrives **blank**. The engine itself
  raises no incident for that *omitted* field (an `.in` name with no backing
  variable resolves to null and blanks) — but this is distinct from a FEEL
  `ioMapping` that **errors**: on the pinned engine (`@nanobpm/engine-wasm` 0.8.1's
  `IO_MAPPING_ERROR` fix — before it, a failed mapping silently blanked, e.g. a
  blocked converge-gate's escalation *question*; see the `e2e/*escalation*.e2e.ts`
  comments) a failed FEEL mapping now raises an **incident** rather than blanking
  through. A consumer that fails fast on the blank value will also incident (e.g.
  `pr.readiness-probe` once read an empty `gateKey`;
  `readGateVars` in `workers/readiness-probe/worker.ts` now *throws* on a blank
  `gateKey`, creating an incident). Tasks like `ensure-base-branch` work only because
  `repo`/`baseBranch` already exist as process variables. Seed any field a task must
  read — **that is not already created in the task's visible process scope** — as a
  real process variable at plan start (e.g. in `startPlan`); don't rely on
  `ioMapping` to synthesise it. (A field already materialised in scope by the
  process — e.g. `ReadinessProbeIn.probe`, seeded per multi-instance child via
  `inputElement="probe"` in `resources/processes/feature.bpmn` — needs no such
  seeding.) A **constant/literal** ioMapping source is different again: a
  `<zeebe:input source="=true" target="lastAttempt"/>` (the readiness-gate
  boundary's last-attempt marker in the readiness-gate, feature and plan-fanout
  models, and the generated `deliveryGraphCompiler.ts`) is
  *evaluated* and materialised into the job's scope, so it needs **no** backing
  process variable — its value is the literal, not a reference to an (absent)
  variable. The "arrives blank" failure above is specific to a field whose value
  must be *derived from a process variable that isn't in scope* (the `gateKey`
  case). Do **not** "fix" a working literal marker like `lastAttempt` by seeding
  it as a process variable: besides being unnecessary, seeding a var an
  in-subprocess gateway reads re-introduces the multi-instance `=null`-shadow
  gotcha above.
- **A per-MI-child value reaches an agent job's reserved `io.nanobpm.agentTask`
  envelope via a worker result key literally NAMED with the dotted path — never a
  dotted `ioMapping` target.** The whole-run seed can only set the
  `io.nanobpm.agentTask` object ONCE at the root (uniform for every cell), so a
  per-slice field (e.g. the implement-cell's deterministic `branch.create =
  feat/<task.id>`, issue #945) can't ride it. A `<zeebe:output
  target="io.nanobpm.agentTask.branch.create">` does NOT work — a dotted ioMapping
  target builds a NESTED `{io:{nanobpm:{agentTask:…}}}` object the flat-key harness
  never reads. The working channel: a worker running in a per-slice process instance (e.g.
  `pr.slice-branch`, the first step of each implement-cell instance — NOT a task in the shared MI body, whose undeclared result keys land on the shared root where a sibling overwrites them) returns a result key literally named
  `"io.nanobpm.agentTask.branch.create"`; the engine propagates worker result
  variables verbatim (mapped or not), materialising a FLAT dotted process variable
  that the harness's `collectEnvelopeFrom` deep-merges with the whole-object seed.
  Derive the value from the ONE canonical `sliceBranchCreate` (app/repoEnvelope.ts)
  so the envelope, the prompt's branch instruction, and the reconcile lookup share a
  single source. `recoverBranchCreate(headers, variables)` (same module) is the ONE
  consumer-side mirror tests use to assert "the harness sees this branch".

