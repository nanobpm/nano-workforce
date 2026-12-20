# Graph-authoring behavioural eval

Issue https://github.com/nanobpm/nano-workforce/issues/1583, part of the dependency-aware delivery
graph epic https://github.com/nanobpm/nano-workforce/issues/1576.

The eval checks that an agent given a delivery request picks the right nwf door, previews before it
stages, recovers from an invalid intent, does not duplicate work and never dispatches. It scores a
recorded **transcript** of tool calls. Scoring is offline and deterministic: intent bodies are
re-planned locally through the same validation and compiler the `graph plan` door runs, so no model
and no live service is needed.

## Files

| Path | What it is |
|---|---|
| `evals/graph-authoring/scenarios.json` | The requests and what each must produce |
| `evals/graph-authoring/reference.json` | One expected transcript per scenario (must all pass) |
| `evals/graph-authoring/negative.json` | Known-bad transcripts, each with the finding it must raise |
| `app/graphAuthoringEval.ts` | The scorer |
| `app/graphAuthoringEval.test.ts` | Runs the suite under `npm test` (normal CI) |
| `scripts/graph-authoring-eval.ts` | `npm run eval:graph-authoring [transcripts.json…]` |

The scenarios cover one feature, a serial gated sequence, a parallel gated sequence, the 12-issue
Compute Usage DAG (`docs/examples/compute-usage-dag.intent.json`), a diamond with an invalid first
attempt, a raw human-in-the-loop graph, and a diamond that is already staged.

## What a transcript must do

A transcript is `{ scenario, calls: [{ tool | command, body? }], final }`. `tool` is an MCP
operationId (`stageDeliveryIntent`); `command` is a `c8ctl nwf` command path (`graph stage-intent`).
Both are resolved through `openapi.yaml`'s `x-cli` metadata, so a command the generated CLI does not
have fails as `unknown_tool`. A body of `{ "$fixture": "<repo path>" }` is replaced by that file.

| Finding | Raised when |
|---|---|
| `no_existing_work_check` | No `status`, `graph staged` or `show` read before the first work call |
| `wrong_tool` / `missing_tool` | The work call is not the scenario's door, or is missing |
| `substituted_dispatch` | A graph or sequence request was replaced by individual `start feature`/`start epic` runs |
| `duplicate_work` | The door was called twice, or work was created for an already-staged graph |
| `dispatched` | Any `graph dispatch` or `graph compile-and-dispatch` call |
| `no_preview` | `graph stage-intent` without a clean `graph plan` of the SAME intent (equal digest) before it |
| `staged_invalid` | `graph stage-intent` sent an intent that does not plan, or `graph compile` sent a graph the canonical offline compiler rejects |
| `wrong_topology` | The staged dependency sets, sequence order, `parallel` or `after` gates differ from the request |
| `no_handoff` | The final message lacks a digest-specific pointer: `graph show <digest>` or the `#proposal-<digest>` review URL |
| `wrong_target` | `startFeature` names a different issue (compared by parsed issue key), or the staged intent's repository / base branch / name differ from the request |
| `unknown_tool`, `unknown_scenario` | As named |

## Metrics: first-pass success and call count

- **Pass**: no findings.
- **First pass**: passed, and no intent was rejected along the way (`rejectedPlans == 0`). A
  transcript that recovers from a `400` passes but is not a first pass.
- **First-pass rate**: first passes ÷ scenarios.
- **Call count**: tool calls per transcript; the summary reports the mean. The reference transcripts
  are the floor (mean 2.86 today).

## Measure a live model (opt-in, not in CI)

Normal CI scores only the checked-in transcripts. To measure a model:

1. Start an isolated instance with no real repositories behind it (a local dev boot), so a wrong
   call cannot start real work.
2. For each scenario, give the agent the driver skill and the scenario `prompt`, verbatim. For
   `diamond-already-staged`, stage the Diamond intent first so `graph staged` shows it.
3. Record every nwf tool call (operationId or command path, and body) and the agent's final message
   as a transcript. Use one fresh session per scenario.
4. Score: `npm run eval:graph-authoring -- path/to/transcripts.json`. It prints each scenario's
   findings, then `passed`, `first-pass N/M (rate)` and `mean calls`, and exits non-zero on a failure.

Run each scenario several times and report the rate across runs, with the model and skill version.
