# AGENTS.md

Guide for AI coding agents in this repository. It holds only what the code and the
CI gates can't tell you. `SPEC.md` is the behavioural source of truth for the
processes; `README.md` covers setup, roles and running; `docs/` holds background.

## What this repo is

`nano-workforce` is an [Urban](https://github.com/jwulf/nano-ide) app that drives
GitHub PRs to review convergence and merge, and can fan a fleet of agents out to
implement an issue. It is a set of durable BPMN processes
(`resources/processes/*.bpmn`) plus host glue (`app/`, `workers/`, `actions/`,
`main.ts`), executed by the nanobpmn engine embedded in the nano broker.

## Engineering principles

- No flaky tests and no retries. A test that fails intermittently, or passes only on a
  rerun, has a product or test defect; root-cause and fix it, because a retry hides it.
- Red, then green. Every bug fix starts with a test that reproduces it, and every new
  feature ships with tests over its surface, so regressions are caught.
- Fix the class, not the instance. Guard the whole failure mode (ideally by a refactor
  that removes it), because the next instance is usually already on its way.
- Derive, don't duplicate. One canonical source and implementation per fact or stage;
  extend the canonical one instead of adding a parallel path, because copies drift.
- Zero warnings or failures. `tsc`, `urban check`, `biome check` and `node --test` must
  all be clean; there are no pre-existing failures to hide behind.
- No internal infrastructure in public artefacts (issues, PRs, comments, commits, code,
  tests, docs): no host names, network names, IPs, ports, tunnels, private URLs or
  account names. Describe by role and use `example.com` / `localhost` in samples,
  because this repo is public.
- No task without a tracked issue or PR. Check for an existing one first and flag it
  if it's in progress, so two agents don't do the same work.

## Shared contracts

Before adding an env/config key, wire-frame shape, shared exported type or
capability-URL scheme, check the registry in `app/contracts.ts` and reuse an
equivalent entry, because parallel work keeps inventing synonyms for one contract.
`npm run check:contracts` enforces it. When you introduce or consume a cross-cutting
contract, post a `kind:"contract"` blackboard entry (`dedupe_key` `<category>:<name>`,
e.g. `env:NANO_X`) so siblings see it in flight. `npm run reconcile:contracts` is
advisory only. Background: `docs/adr/0004-shared-contract-coordination.md`.

## BPMN

- Hand-author the semantic model; never hand-edit `<bpmndi:…>`. Regenerate it with
  `npm run layout <file.bpmn>` after any flow change (`layout:check` fails otherwise),
  because the layout regenerates the whole diagram and clobbers hand edits.
- Don't write `cancelActivity="true"`: it's the default and the layout strips it, so
  `layout:check` drifts on the next relayout.
- One task per `.bpmn` file in a fan-out, because two independent relayouts of one
  diagram diverge everywhere and the merged result fails `layout:check`. Coarsen the
  tasks instead of serialising them with a `dependsOn` edge.

## Deploying resources

Everything under `resources/` (recursively) deploys to the engine and nothing outside
it does, so docs live in `docs/`. `nano.app.json` declares no `models` block. Agent
service tasks link their prompt with a declared link, for example
`<zeebe:linkedResource resourceId="prompts/<token>.md" bindingType="latest" resourceType="GenericScript" linkName="prompt"/>`;
the id is the `resources/`-relative path (Markdown or JSON prompts), because a bare basename resolves to nothing
and the agent silently runs without a prompt (`npm run check:prompts` catches it).
Pass per-run values as job variables or `appendPrompt` FEEL; deploy-time `{{token}}`
templating is gone.

## Engine capabilities

The engine has Zeebe-parity event-based gateways, timer/message/error/signal boundary
events (interrupting and non-interrupting) and FEEL timer durations
(`<bpmn:timeDuration>=someVar</…>`). Bound every durable wait in the process (a
gateway racing the message against a timer, or a boundary event), because the engine
owns token semantics and a poller-side timeout is a second, drifting implementation.
The `defineFlow` builder can't express these constructs yet, so write them in XML.

## Testkit (WASM) engine quirks

- A completed instance's variables are folded away (`snapshot()` shows `{}`). Assert
  variables while the instance is still parked, or route through a FEEL gateway and
  assert `app.snapshot().takenSequenceFlows`. That list is engine-global and
  cumulative, so use one instance per booted app.
- A `zeebe:input source="=null"` seed shadows a job-completion value at a gateway right
  after it inside a multi-instance subprocess. Don't seed a variable an in-subprocess
  gateway reads; hoist it with `<zeebe:output source="=var" target="var"/>` on the
  service task instead.

## Data envelopes

Background and history: `docs/data-envelopes.md`.

- Message payloads (`nano:dataEnvelope` across correlation) are scalar-only; join a
  list to a string before publishing. Worker job I/O shapes do support `list="true"`
  arrays, so derive array inputs from the model rather than hand-typing them.
- A worker `dataEnvelope.in` field is read by name from process scope. An `ioMapping`
  input that invents a new name is ignored and the field arrives blank, so seed such
  values as real process variables (e.g. in `startPlan`).
- Literal ioMapping sources (e.g. `source="=true" target="lastAttempt"`) are evaluated
  and need no backing variable; don't seed them as process variables.
- A per-slice value for the `io.nanobpm.agentTask` envelope travels as a worker result
  key literally named with the dotted path (e.g. `"io.nanobpm.agentTask.branch.create"`),
  returned from a worker in the per-slice instance. A dotted `ioMapping` target builds a
  nested object the harness never reads. Derive branch names from `sliceBranchCreate`
  (`app/repoEnvelope.ts`).

- Every external-agent task declares explicit `zeebe:output` mappings for its prompt's result
  fields only: with none, the engine hoists the agent's whole completion into process scope.
  Never read an engine-owned variable in those outputs (the agent's local value wins); do
  counters in the `<agent>-settle` event after the task. A worker that needs
  `io.nanobpm.agentResult` wraps itself in `withAgentResult`, because FEEL can't name it.
  Boundary events ignore `ioMapping` outputs. See `SPEC.md` §4.

## Urban page runtime quirks

- `badge` columns render for any non-empty string, so `0` shows a badge. Store `NULL`
  for "not set", in the derivation and in every writer that clears it.
- `showWhenField` uses JS truthiness, so `0` and `NULL` both hide.
- `detail.fields` render as plain text. For a clickable value, use a grid column with
  `linkField`.
- Renderer kinds are fixed by the installed `@nanobpm/urban`. Check the `RENDERERS` map
  in `node_modules/@nanobpm/urban/dist/runtime/core/modules/pages.js` before using one,
  because issues and changelogs mention renderers that never shipped. Build composite
  visuals as `dataGrid` column renderers.
- The top nav lives in `pages/_nav.json`; edit it and run `npm run sync:nav`
  (`sync:nav:check` gates drift).

## The poller owns liveness

External (GitHub) state is reconciled by the self-scheduling poll loop in
`app/service.ts`. Add a new external watch as another idempotent pass there. A pass
must always leave forward progress possible: never park a PR on a status no pass scans,
and never depend on an external actor the app doesn't trigger itself, because either
wedges the PR.

## Database migrations

`db/migrations/*.sql` apply on boot, forward-only; `npm run check:migrations` gates
prefixes and immutability.

- Expand and contract: add nullable or defaulted columns and new tables. Dropping or
  renaming takes two releases: release N stops reading the old shape, and only release
  N+1 drops it, because a running older node still reads it during a rolling upgrade.
- A merged migration is immutable (no rename, delete or edit), because the ledger is
  keyed by filename. Add a new migration instead.
- Take the next prefix from `origin/main`, not your branch point. Prefix blocks are not
  pre-assigned; when two open PRs collide, the one landing second merges `main` and runs
  `npm run renumber:migrations`.
- Healing an install wedged by a pre-gate rename: `docs/maintainer-runbook.md`.

## Running and gates

Node is the only runtime (`node --experimental-strip-types`, `node:test`). The gate
list is `.github/workflows/ci.yml` (plus `invariants.yml` and `pr-title-lint.yml`);
run the same `npm run …` steps locally before pushing.

- Fresh clone: run `npm ci` first (`scripts/check.sh` does it itself when the tools are missing). Keep `.npmrc` (`allow-remote=root`), because the
  remote-tarball dependency `bpmn-auto-layout` fails with `EALLOWREMOTE` without it.
- `nano-generated/*` is gitignored output of `urban gen`. Never commit it. Run
  `npm run gen` before running a single test file directly, because only the `npm`
  pre-hooks regenerate it and the import otherwise fails with `ERR_MODULE_NOT_FOUND`.
- Iterate on targeted files:
  `node --experimental-strip-types scripts/run-unit-tests.ts a.test.ts b.test.ts`.
  Run the full `npm test` once before opening the PR; it ends with a slowest-files
  report.
- Boot apps in tests with `bootPreMigrated` from `#test-boot`, not `bootTestApp`
  (enforced by `test/bootApp.test.ts`).
- `e2e:gateway` needs `NWF_GATEWAY_BIN` pointing at a released gateway binary; it skips
  otherwise.

## Repo conventions

- Sign off every commit (`git commit -s`); the DCO check fails without it.
- Conventional Commits, imperative mood. Review fix-ups are `chore:`.
- PRs squash-merge, so the PR title is the release trigger: `feat:` is a minor,
  `fix:`/`perf:`/`refactor:`/`build:`/`revert:`/`docs:` a patch, and
  `chore:`/`ci:`/`test:`/`style:` are not released. Title user-facing work `feat:`. If a
  non-releasing title slips through, push an empty releasable commit
  (`git commit --allow-empty -s -m "feat(scope): …"`). The grammar lives only in
  `app/prTitle.ts`. Slice numbers go inside the subject: `feat: port x (S5)`.
- Work on a branch off `origin/main` and reference the issue (`Closes #NN`). Never
  force-push `main`; use `--force-with-lease` on feature branches.

## Merge queue

`main` is protected by a ruleset with a merge queue: add PRs to the queue, don't merge
directly. Required checks are `typecheck + test (Node)`, `whole-repo invariants` and
`Conventional PR title`. `whole-repo invariants` runs on `pull_request` (required, or
the PR could never enter the queue), on `merge_group` (the prospective merged commit,
which catches merge skew such as duplicate migration prefixes), on push to `main`, on a
daily schedule and on `workflow_dispatch`. Grouping is all-green, so one red entry
fails the batch.

Releases push to `main` through a dedicated GitHub App listed as a ruleset bypass
actor. When editing the `main` ruleset, keep that App in `bypass_actors`, or every
release fails. Details: `docs/maintainer-runbook.md`.

## Distributed fleet

The fleet's callback URLs derive from `NANO_WORKFORCE_BASE_URL`; see the README section
"Fleet networking (remote workers)".
