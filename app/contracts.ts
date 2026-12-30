// nano-workforce — the durable contract registry (issue #227, ADR 0004).
//
// THE PROBLEM this exists to kill: parallel/sliced agent work keeps producing *two divergent
// representations of one contract* — an env-key synonym (the canonical `NANO_WORKFORCE_BASE_URL`
// vs. retired names like `NANO_PR_PUBLIC_BASE_URL`/`NANO_PR_BASE_URL`, #226/#223), a wire-shape
// drift (a producer emitting a legacy frame the hub no longer accepts, nano-ide #234), two type
// names for one shape — each authored independently against a mock, with the divergence only
// discovered at runtime.
//
// THE FIX: a first-class, *committed and executable* source of truth for every cross-cutting
// contract. Declare-once entries (env/config keys, wire-frame shapes, shared exported type/interface
// names, capability-URL schemes) with an owner + semantics per entry. Because the registry is code:
//   - env/config keys are parsed through ONE typed schema ({@link ENV_CONTRACTS} + {@link readEnv}),
//     so a duplicate or synonymous key is a compile/lint failure (`scripts/check-contracts.ts`),
//     never a silent runtime fallback — the #223 cascade cannot be reintroduced;
//   - a rejected synonym (an old name we deliberately retired) is recorded here, so its reappearance
//     in code is a hard CI failure, not a phantom fallback;
//   - the reconciliation pass (`app/contractReconcile.ts`) reads this registry alongside the whole
//     blackboard and flags synonyms / contradictions / mock-vs-real skew.
//
// The registry is the DURABLE truth; the blackboard `contract` kind (app/blackboard.ts) is the
// LIVE, in-flight signal ("I am introducing / consuming contract X") so siblings in a wave see a new
// contract *before* they independently invent a synonym. Neither alone suffices.

/** The kinds of cross-cutting contract the registry coordinates. */
export type ContractCategory = "env" | "wire" | "type" | "capability-url";

/** Fields shared by every contract entry: a stable name, an owning subsystem, and human semantics. */
interface ContractBase {
  /** The canonical name (env var, wire op/frame, exported type, or URL scheme id). */
  readonly name: string;
  /** The subsystem/module that owns this contract (where its canonical definition lives). */
  readonly owner: string;
  /** What the contract means — enough for a sibling to decide "is mine the same as this?". */
  readonly semantics: string;
}

/** An env/config key. Parsed through the one typed schema; `default` documents the fallback. */
export interface EnvContract extends ContractBase {
  readonly category: "env";
  /** The documented default when the key is unset/blank (omit for a required secret). */
  readonly default?: string;
  /** Names we DELIBERATELY retired for this value. Their reappearance in code is a CI failure — a
   * retired synonym must never come back as a silent fallback (the #223 failure mode). */
  readonly rejectedSynonyms?: readonly string[];
  /** True for a secret/credential whose value must never be logged or defaulted. */
  readonly secret?: boolean;
}

/** A wire-frame shape that crosses a process/transport boundary (e.g. a relay control frame). */
export interface WireContract extends ContractBase {
  readonly category: "wire";
  /** A concise, executable-where-possible description of the frame shape both sides must share. */
  readonly shape: string;
}

/** A shared exported type/interface name that more than one slice depends on. */
export interface TypeContract extends ContractBase {
  readonly category: "type";
  /** The module the canonical definition is exported from — the ONE import both sides must use. */
  readonly module: string;
}

/** A capability-URL scheme: how a token-scoped side-channel URL is assembled. */
export interface CapabilityUrlContract extends ContractBase {
  readonly category: "capability-url";
  /** The URL template (documented), e.g. `<base>/app/api/hooks/blackboard?token=<token>`. */
  readonly scheme: string;
}

export type Contract = EnvContract | WireContract | TypeContract | CapabilityUrlContract;

// ---------------------------------------------------------------------------------------------
// The one typed env schema. EVERY config-family env key MUST be declared here; the CI check
// (`scripts/check-contracts.ts`) fails the build if code reads a config key that is not declared,
// or reads a rejected synonym. This makes the schema the single source of truth for config keys.
// ---------------------------------------------------------------------------------------------

export const ENV_CONTRACTS = {
  NANO_WORKFORCE_BASE_URL: {
    category: "env",
    name: "NANO_WORKFORCE_BASE_URL",
    owner: "app/blackboard.ts",
    semantics:
      "Externally-reachable base URL agents use to reach this app (must resolve from wherever the agent runs). Drives every plan's blackboard capability URL.",
    default: "http://localhost:3000",
    // Retired synonyms, recorded so their reintroduction is a CI failure rather than a silent second
    // name for one value: `NANO_PR_PUBLIC_BASE_URL` was coalesced into this canonical name in #226;
    // `NANO_PR_BASE_URL` was a phantom fallback introduced in #53 (2dcfb8a) and cleaned up per #223.
    rejectedSynonyms: ["NANO_PR_PUBLIC_BASE_URL", "NANO_PR_BASE_URL"],
  },
  NANO_RUN_WAIT_MAX_WAITERS: {
    category: "env",
    name: "NANO_RUN_WAIT_MAX_WAITERS",
    owner: "operations/waitRun.ts",
    semantics:
      "Global cap on concurrently held `GET /run/wait` long-polls (issue #1057). Beyond it the route answers 429 with Retry-After, so reconnecting clients cannot pile up orphan waiters. Positive integer.",
    default: "64",
  },
  NANO_PR_POLL_MS: {
    category: "env",
    name: "NANO_PR_POLL_MS",
    owner: "main.ts",
    semantics: "Poller cadence in milliseconds for the self-scheduling reconciliation loop.",
    default: "60000",
  },
  NANO_REVIEW_POLL_MS: {
    category: "env",
    name: "NANO_REVIEW_POLL_MS",
    owner: "main.ts",
    semantics:
      "Cadence in milliseconds of the dedicated review-wait pass (issue #1390): `pollReviews` also runs on this faster loop so a waiting_review PR is visited every few minutes, independent of the full poll pass.",
    default: "120000",
  },
  NANO_APP_LEASE_TTL_MS: {
    category: "env",
    name: "NANO_APP_LEASE_TTL_MS",
    owner: "app/appLease.ts",
    semantics:
      "How long in milliseconds the single active app's lease on the engine lasts without a renewal (issue #2041). After the active app is lost, a start on another machine waits up to one and two thirds of it. Minimum 1000; 0 disables the lease, so a second app on the engine goes undetected.",
    default: "30000",
  },
  NANO_PR_CLONE_TIMEOUT_MS: {
    category: "env",
    name: "NANO_PR_CLONE_TIMEOUT_MS",
    owner: "app/repoEnvelope.ts",
    semantics:
      "Clone timeout in milliseconds emitted as `repository.cloneTimeoutMs` in the agent-task envelope so the c8ctl harness raises its 120s default for large-repo provisioning (branch-scoped blobless clones of big monorepos still approach/exceed 120s; issue #694). Inherited by both the review-round and merge paths via the one `repoEnvelopeVars` builder.",
    default: "600000",
  },
  NANO_STOP_GATE_COMMANDS: {
    category: "env",
    name: "NANO_STOP_GATE_COMMANDS",
    owner: "app/stopGate.ts",
    semantics:
      "nwf's per-repo stop-gate check command (issue #1947): a JSON object `{ \"owner/repo\": \"<shell command>\" }`. Emitted as `io.nanobpm.agentTask.stopGate.command` — the FALLBACK the harness Stop hook runs when the repo ships no `scripts/check.sh` / `.nwf/check.sh`. Unset/malformed → no fallback (no gate for a repo without a script).",
    default: "",
  },
  NANO_DELIVERY_LAYOUT_TIMEOUT_MS: {
    category: "env",
    name: "NANO_DELIVERY_LAYOUT_TIMEOUT_MS",
    owner: "app/layoutOffThread.ts",
    semantics:
      "Bound (ms) on the delivery-graph BPMN autolayout (`layoutBpmn` → `bpmn-auto-layout`), which runs OFF the main event loop in a `node:worker_threads` worker (`layoutBpmnOffThread`, issue #854). It is the TOTAL budget for all layout attempts (issue #1005): the expanded layout gets a share and, on expiry or a LayoutError, a collapsed-sub-process retry gets the remainder; if both fail the graph deploys with a basic grid DI — layout alone never fails a preview or launch. On expiry the worker is terminated rather than left hanging — the inline layout previously froze the whole app (no HTTP, no poll passes) for the entire superlinear run (#852). Shared by both the dispatch (`dispatchDeliveryGraphRun` → `compileDeliveryGraph`) and preview (`previewProposalBpmn`) paths, which both funnel through the one `layoutDeliveryDiagram` entry point.",
    default: "300000",
  },
  NANO_DELIVERY_LAYOUT_MAX_CONCURRENCY: {
    category: "env",
    name: "NANO_DELIVERY_LAYOUT_MAX_CONCURRENCY",
    owner: "app/layoutOffThread.ts",
    semantics:
      "Maximum number of delivery-graph BPMN autolayout workers (`layoutBpmnOffThread`, issue #854) allowed to run CONCURRENTLY. Each layout is a CPU-bound `node:worker_threads` worker running the superlinear `bpmn-auto-layout` pass; overlapping preview/dispatch requests would otherwise spawn an UNBOUNDED number of them and saturate CPU/memory, starving the very event loop this off-thread move exists to protect. Excess layouts queue (FIFO) for a slot via the shared `Semaphore`. It also sizes the persistent pool of reusable layout workers (issue #1469): a worker that finished a layout is parked idle (unref'd) and reused, so the ~0.8s worker startup is not paid per layout; a timed-out/failed worker is terminated and replaced. Capacity is fixed at first use, so a retune needs a restart (unlike the per-call timeout).",
    default: "2",
  },
  NANO_PR_MAX_ROUNDS: {
    category: "env",
    name: "NANO_PR_MAX_ROUNDS",
    owner: "app/serviceConfig.ts",
    semantics: "Maximum review rounds before a PR escalates.",
    default: "20",
  },
  NANO_PR_MAX_CI_FIX_ROUNDS: {
    category: "env",
    name: "NANO_PR_MAX_CI_FIX_ROUNDS",
    owner: "app/serviceConfig.ts",
    semantics: "Maximum CI-fix attempts per PR.",
    default: "3",
  },
  NANO_PR_MAX_REBASE_ROUNDS: {
    category: "env",
    name: "NANO_PR_MAX_REBASE_ROUNDS",
    owner: "app/serviceConfig.ts",
    semantics: "Maximum rebase attempts per PR.",
    default: "3",
  },
  NANO_PR_MAX_MERGE_RETRIES: {
    category: "env",
    name: "NANO_PR_MAX_MERGE_RETRIES",
    owner: "app/serviceConfig.ts",
    semantics: "Maximum transient base/head-moved merge-race retries per PR before escalating.",
    default: "5",
  },
  NANO_PR_MAX_ACK_RETRIES: {
    category: "env",
    name: "NANO_PR_MAX_ACK_RETRIES",
    owner: "app/serviceConfig.ts",
    semantics:
      "Maximum bounded review-round re-dispatches the convergence loop makes to auto-ack unacked suppressed advisories before escalating to a human (#796); 0 escalates on the first ack-only block.",
    default: "2",
  },
  NANO_PR_MAX_ADVERSARIAL_PASSES: {
    category: "env",
    name: "NANO_PR_MAX_ADVERSARIAL_PASSES",
    owner: "app/serviceConfig.ts",
    semantics:
      "Maximum local adversarial-review agent passes per convergence round before the round parks for a Copilot review (#844); non-blank findings re-dispatch review-round. Off by default (0, #883); set it to 1 or more to opt in.",
    default: "0",
  },
  NANO_PR_ADVERSARIAL_ROUNDS: {
    category: "env",
    name: "NANO_PR_ADVERSARIAL_ROUNDS",
    owner: "app/serviceConfig.ts",
    semantics:
      "Per-PR adversarial-review budget (#1361): the stage runs only in convergence rounds 1..N, in addition to the per-round NANO_PR_MAX_ADVERSARIAL_PASSES cap. 0 disables the stage.",
    default: "2",
  },
  NANO_PR_MAX_MERGE_STALL_ROUNDS: {
    category: "env",
    name: "NANO_PR_MAX_MERGE_STALL_ROUNDS",
    owner: "app/serviceConfig.ts",
    semantics:
      "Maximum mergeable-wait-timeout stall-probe re-derivations (dead-poller backstop, #636) AND `waiting`-verdict re-poll probes (#774) before escalating; 0 escalates on the first stall.",
    default: "3",
  },
  NANO_PR_REVIEW_WAIT_TIMEOUT: {
    category: "env",
    name: "NANO_PR_REVIEW_WAIT_TIMEOUT",
    owner: "app/serviceConfig.ts",
    semantics: "How long to wait for a review before nudging/escalating (FEEL/ISO-8601 duration).",
    default: "PT30M",
  },
  NANO_ESCALATION_STEWARD: {
    category: "env",
    name: "NANO_ESCALATION_STEWARD",
    owner: "app/escalationSteward.ts",
    semantics:
      "Escalation-steward master switch (issue #889): `off`/`0`/`false`/`no` disables the timer loop entirely; anything else (or unset) leaves it enabled.",
  },
  NANO_ESCALATION_STEWARD_INTERVAL: {
    category: "env",
    name: "NANO_ESCALATION_STEWARD_INTERVAL",
    owner: "app/escalationSteward.ts",
    semantics:
      "How often the escalation-steward timer fires (FEEL/ISO-8601 duration or `R/PT…` cycle), pacing the steward tick (issue #889).",
    default: "R/PT30M",
  },
  NANO_COMPUTE_COLLECT: {
    category: "env",
    name: "NANO_COMPUTE_COLLECT",
    owner: "app/computeCollect.ts",
    semantics:
      "Compute-usage collection switch (issue #1555): collection of foreground Bash resource usage from Agent Instance History into the `compute_command_usage` projection runs BY DEFAULT every minute, independent of the friction sweep. Set to `off` (or `false`/`0`) to disable it.",
  },
  NANO_RELEASE_GATE_MODES: {
    category: "env",
    name: "NANO_RELEASE_GATE_MODES",
    owner: "app/deferredFollowUp.ts",
    semantics:
      "Per-repo release-gate mode for open `deferred-from-review` follow-ups (issue #1359): a comma-separated `owner/repo=mode` list, mode `approval` (block the release on a release-approval human task listing them) or `notes` (list them under 'Known limitations' in the release notes). Unlisted repos default to `approval`. Read by `releaseGateMode` when the release-gate process starts.",
  },
  NANO_COMPUTE_GUIDANCE: {
    category: "env",
    name: "NANO_COMPUTE_GUIDANCE",
    owner: "app/computeActivationGuidance.ts",
    semantics:
      "Opt-in activation-guidance experiment (issue #1562): OFF by default. `on` (or `true`/`1`) appends a bounded, measured-cost advisory to treatment-cohort delivery agent prompts (cohort is stable per run key) and records exposures in `compute_guidance_exposures`. Never changes required checks, tools or command limits; fails open when unavailable or stale.",
  },
  NANO_FRICTION_REPO: {
    category: "env",
    name: "NANO_FRICTION_REPO",
    owner: "app/friction.ts",
    semantics:
      "The friction sweep's opt-in switch AND target (issue #1073, #1100): the `owner/repo` the sweep (resources/processes/friction-sweep.bpmn) files its deduplicated agent-friction findings into, as issues labelled `friction`. UNSET (or blank) means the sweep is OFF — the poller (`pollFrictionSweep`, app/service.ts) never starts an instance. No default: a deployment must name a repo it owns. Read by the poller (switch), `pr.friction-collect` (open findings to dedupe against) and `pr.friction-file` (every GitHub write).",
  },
  NANO_WORKFORCE_WATCHED_REPOS: {
    category: "env",
    name: "NANO_WORKFORCE_WATCHED_REPOS",
    owner: "app/intermittentTests.ts",
    semantics:
      "Comma-separated `owner/name` repos whose open `intermittent-test` issues the app lists for the operator's hourly sweep (issue #1182): refreshed by the poller (`refreshIntermittentTests`) and served by GET /app/api/intermittent-tests. Empty/unset means none.",
    default: "",
  },
  NANO_UNMANAGED_PR_SCAN_INTERVAL: {
    category: "env",
    name: "NANO_UNMANAGED_PR_SCAN_INTERVAL",
    owner: "app/unmanagedPrs.ts",
    semantics:
      "How often the poller's orphan scan (issue #1223) lists each watched repo's (`NANO_WORKFORCE_WATCHED_REPOS`) open PRs — ONE GitHub call per repo per scan — and records the ones with no convergence loop here in `unmanaged_prs` (ISO-8601 duration). A malformed or zero value falls back to the default.",
    default: "PT1H",
  },
  NANO_UNMANAGED_PR_AUTO_ADOPT: {
    category: "env",
    name: "NANO_UNMANAGED_PR_AUTO_ADOPT",
    owner: "app/unmanagedPrs.ts",
    semantics:
      "Opt-in per-repo auto-adopt policy for unmanaged open PRs (issue #1223): `owner/repo=bot,orphaned;owner/other=orphaned` (classes: bot | orphaned | external). The orphan scan starts a convergence loop for each matching non-draft PR — bot PRs auto-merge for patch/minor and converge-only for majors; others use the default merge policy. Empty/unset = off (operators adopt by hand).",
    default: "",
  },
  NANO_CONFLICT_STRATEGY: {
    category: "env",
    name: "NANO_CONFLICT_STRATEGY",
    owner: "app/conflictStrategy.ts",
    semantics:
      "Per-repo conflict strategy (issue #1537): `owner/repo=merge;owner/other=rebase`. How the branch-updating agents (merge-loop rebase, fix-ci, review round) bring a PR up to date with its base: `merge` merges the base in and pushes normally (no force-push); `rebase` rebases in place and force-pushes with lease. Overrides the built-in seed (camunda/camunda=rebase); a repo with neither uses `rebase` when its base branch requires linear history, else `merge`.",
    default: "",
  },
  NANO_TRIAGE_REPLY_TIMEOUT: {
    category: "env",
    name: "NANO_TRIAGE_REPLY_TIMEOUT",
    owner: "app/triage.ts",
    semantics:
      "How long the issue-triage process (resources/processes/issue-triage.bpmn, issue #1157) waits for the issue author to reply to a request for missing information before it ends the run as `stale` (ISO-8601 duration). Seeded as `replyTimeout` at start; drives the timer arm of the reply/timeout event-based gateway. A malformed value falls back to the default.",
    default: "P7D",
  },
  NANO_CONFLICT_HOTSPOT_THRESHOLD: {
    category: "env",
    name: "NANO_CONFLICT_HOTSPOT_THRESHOLD",
    owner: "app/conflictHotspots.ts",
    semantics:
      "How many merge-loop rebase conflicts a file must reach within the last 7 days before the poller files ONE (deduplicated) refactor issue in its repo asking to split it (issue #1498). A non-negative integer; `0` disables filing (conflicts are still recorded and ranked). A malformed value falls back to the default.",
    default: "5",
  },
  NANO_FRICTION_INTERVAL: {
    category: "env",
    name: "NANO_FRICTION_INTERVAL",
    owner: "app/friction.ts",
    semantics:
      "How often the poller starts a friction sweep when `NANO_FRICTION_REPO` is set (ISO-8601 duration, or an `R/P…` cycle whose period is used), parsed with the canonical `isoDurationToMs` (issue #1100). A malformed or zero value falls back to the default.",
    default: "PT12H",
  },
  NANO_FRICTION_MAX_LAG: {
    category: "env",
    name: "NANO_FRICTION_MAX_LAG",
    owner: "app/friction.ts",
    semantics:
      "Bounded friction-sweep lag (issue #2030, ISO-8601 duration): when the sweep watermark lags `now` by more than this, the next sweep advances it to `now − NANO_FRICTION_INTERVAL` before collecting, records the skipped range on its sweep row and surfaces it in `nwf status` and the sweep summary. A malformed or zero value falls back to the default.",
    default: "PT48H",
  },
  NANO_FRICTION_MIN_OCCURRENCES: {
    category: "env",
    name: "NANO_FRICTION_MIN_OCCURRENCES",
    owner: "app/friction.ts",
    semantics:
      "Friction-sweep filing threshold (issue #1073): `pr.friction-file` skips a proposed finding with fewer than this many occurrences.",
    default: "3",
  },
  NANO_FRICTION_MIN_RUNS: {
    category: "env",
    name: "NANO_FRICTION_MIN_RUNS",
    owner: "app/friction.ts",
    semantics:
      "Friction-sweep filing threshold (issue #1073): `pr.friction-file` skips a proposed finding whose evidence spans fewer than this many distinct agent runs (a one-run quirk is not friction).",
    default: "2",
  },
  NANO_FRICTION_DIGEST_MAX_CHARS: {
    category: "env",
    name: "NANO_FRICTION_DIGEST_MAX_CHARS",
    owner: "app/friction.ts",
    semantics:
      "Hard cap (characters) on the bounded, redacted friction digest `pr.friction-collect` hands the `senior:friction-analyst` agent (issue #1073). Raw transcripts never leave the collector; over the cap the digest degrades to per-run summaries, then truncates.",
    default: "24000",
  },
  NANO_FRICTION_VERIFY_RUNS: {
    category: "env",
    name: "NANO_FRICTION_VERIFY_RUNS",
    owner: "app/friction.ts",
    semantics:
      "Friction fix check (issue #1382): once this many agent runs have been swept since a fix's deploy time with zero covered signals (outside outage windows), the sweep comments \"verified\" on the friction issue and closes it as completed.",
    default: "20",
  },
  NANO_FRICTION_LEASE_MS: {
    category: "env",
    name: "NANO_FRICTION_LEASE_MS",
    owner: "app/friction.ts",
    semantics:
      "Expiry (milliseconds) of the friction sweep's singleton DB lease (issue #1073). Exactly one friction-sweep instance sweeps at a time; a crashed or cancelled holder's lease lapses after this bound so the next poller-started sweep (every NANO_FRICTION_INTERVAL) takes over (the watermark makes the takeover safe).",
    default: "21600000",
  },
  NANO_CLOSER_LOOK_MAX_ROUNDS: {
    category: "env",
    name: "NANO_CLOSER_LOOK_MAX_ROUNDS",
    owner: "app/closerLookSteward.ts",
    semantics:
      "Per-PR cap on escalation-steward assessments of a Copilot 'Needs a closer look' gate (issue #1358). Once the steward has assessed a PR's closer-look gate this many times it accepts with deferred follow-ups by default, unless an abstain rule applies.",
    default: "3",
  },
  NANO_ESCALATION_STEWARD_MIN_AGE_MS: {
    category: "env",
    name: "NANO_ESCALATION_STEWARD_MIN_AGE_MS",
    owner: "app/escalationSteward.ts",
    semantics:
      "Minimum age (ms) an open escalation must reach before the steward considers it, so a human already answering wins (issue #889).",
    default: "300000",
  },
  NANO_ISSUE_LABELLING: {
    category: "env",
    name: "NANO_ISSUE_LABELLING",
    owner: "app/issueLabelling.ts",
    semantics:
      "Issue-triage master switch (issue #896): `on`/`1`/`true`/`yes` enables the daily `issue-labelling` tick; anything else (or unset) makes each timer-started instance a no-op. OFF by default.",
    default: "off",
  },
  NANO_ISSUE_LABELLING_REPOS: {
    category: "env",
    name: "NANO_ISSUE_LABELLING_REPOS",
    owner: "app/issueLabelling.ts",
    semantics:
      "Comma-separated `owner/repo` list the issue-labelling tick scans for unlabelled open issues (issue #896). Empty → nothing is triaged.",
  },
  NANO_ISSUE_LABELLING_MAX_ISSUES: {
    category: "env",
    name: "NANO_ISSUE_LABELLING_MAX_ISSUES",
    owner: "app/issueLabelling.ts",
    semantics: "Maximum untriaged issues collected per repo per issue-labelling tick (issue #896), bounding agent work and label writes.",
    default: "20",
  },
  NANO_PR_REVIEW_NUDGE_MINUTES: {
    category: "env",
    name: "NANO_PR_REVIEW_NUDGE_MINUTES",
    owner: "app/serviceConfig.ts",
    semantics: "Minutes between review nudges.",
  },
  NANO_PR_MERGE_LANDED_WAIT_TIMEOUT: {
    category: "env",
    name: "NANO_PR_MERGE_LANDED_WAIT_TIMEOUT",
    owner: "app/serviceConfig.ts",
    semantics:
      "How long the merge loop waits for a queued PR to actually land before escalating (FEEL/ISO-8601 duration).",
  },
  NANO_PR_MERGEABLE_WAIT_TIMEOUT: {
    category: "env",
    name: "NANO_PR_MERGEABLE_WAIT_TIMEOUT",
    owner: "app/serviceConfig.ts",
    semantics:
      "How long the merge loop waits for the poller's `merge-ready` before the stall-probe timer arm fires (dead-poller backstop, #636; FEEL/ISO-8601 duration).",
  },
  NANO_PR_DEPS_WAIT_TIMEOUT: {
    category: "env",
    name: "NANO_PR_DEPS_WAIT_TIMEOUT",
    owner: "app/serviceConfig.ts",
    semantics:
      "How long the merge loop waits at `wait-deps` for recorded dependencies to merge before escalating to a human (#1134; ISO-8601 duration, default PT24H).",
  },
  NANO_PR_MERGEABLE_REPOLL_INTERVAL: {
    category: "env",
    name: "NANO_PR_MERGEABLE_REPOLL_INTERVAL",
    owner: "app/serviceConfig.ts",
    semantics:
      "How long the merge loop waits before re-deriving mergeability when `gw-mergeable` sees an async-`UNKNOWN` `\"waiting\"` verdict, instead of escalating to a human (#774; bounded by `NANO_PR_MAX_MERGE_STALL_ROUNDS`; FEEL/ISO-8601 duration).",
  },
  NANO_PR_CHECKS_PENDING_TIMEOUT: {
    category: "env",
    name: "NANO_PR_CHECKS_PENDING_TIMEOUT",
    owner: "app/serviceConfig.ts",
    semantics:
      "How long the merge loop lets a PR's checks stay pending on one head (measured from the first probe that saw them pending; reset when the head moves) before escalating with the pending check names. Pending-check re-polls are NOT charged to `NANO_PR_MAX_MERGE_STALL_ROUNDS` (#1215; FEEL/ISO-8601 duration).",
    default: "PT90M",
  },
  NANO_PR_AUTO_MERGE: {
    category: "env",
    name: "NANO_PR_AUTO_MERGE",
    owner: "app/serviceConfig.ts",
    semantics: "Whether the app auto-merges a converged PR (1/0).",
    default: "1",
  },
  NANO_PR_MERGE_METHOD: {
    category: "env",
    name: "NANO_PR_MERGE_METHOD",
    owner: "app/serviceConfig.ts",
    semantics: "Merge method for auto-merge (squash|merge|rebase).",
    default: "squash",
  },
  NANO_PR_MERGE_ADMIN: {
    category: "env",
    name: "NANO_PR_MERGE_ADMIN",
    owner: "app/serviceConfig.ts",
    semantics: "Whether to merge with admin override (1/0).",
    default: "0",
  },
  NANO_PR_GITHUB_HTTP_CLIENT: {
    category: "env",
    name: "NANO_PR_GITHUB_HTTP_CLIENT",
    owner: "app/githubHttpClient.ts",
    semantics: "On the gh transport, serve submit-path GitHub reads from the shared in-process keep-alive client (on|off).",
    default: "on",
  },
  NANO_PR_GITHUB_TRANSPORT: {
    category: "env",
    name: "NANO_PR_GITHUB_TRANSPORT",
    owner: "app/github.ts",
    semantics: "GitHub transport selector (auto|cli|rest).",
    default: "auto",
  },
  NANO_PR_WEBHOOK_SECRET: {
    category: "env",
    name: "NANO_PR_WEBHOOK_SECRET",
    owner: "operations/*.ts (agentic HTTP hooks)",
    semantics:
      "Shared secret authenticating the agentic supply HTTP-hook operations (getAgenticSupply / getAgentInstructions / listActivePrs / getVersion / agentCompleteEscalation / revertEscalationCompletion). Also the fallback secret for NANO_AGENTIC_SECRET.",
    secret: true,
  },
  NANO_AGENTIC_SECRET: {
    category: "env",
    name: "NANO_AGENTIC_SECRET",
    owner: "main.ts",
    semantics:
      "Secret authenticating the agentic supply endpoint and the agent GitHub-call ingest (ingestGithubAgentCalls, issue #1345); falls back to NANO_PR_WEBHOOK_SECRET when unset.",
    secret: true,
  },
  NANO_AGENTIC: {
    category: "env",
    name: "NANO_AGENTIC",
    owner: "main.ts",
    semantics:
      "Feature flag for the agentic supply endpoint; a value of 0/off/false/no disables it (enabled when unset).",
  },
  NANO_AGENTIC_ALLOW_WIDE_BIND: {
    category: "env",
    name: "NANO_AGENTIC_ALLOW_WIDE_BIND",
    owner: "main.ts",
    semantics:
      "Explicit override (1/on/true/yes) letting the LOCAL-mode agentic channel start on a non-loopback bind (issue #1206). Unset → a wide bind in LOCAL mode refuses to start; use NANO_AGENTIC_SECRET (SECURE mode) for remote fleets instead.",
  },
  NANO_AGENTIC_MIN_HARNESS_PROTOCOL: {
    category: "env",
    name: "NANO_AGENTIC_MIN_HARNESS_PROTOCOL",
    owner: "app/harnessProtocol.ts",
    semantics:
      "Minimum worker-harness protocol version a worker must advertise at enrolment to be considered healthy (issue #802). A worker advertising a version below this — or advertising NO version at all (absent = stale) — is flagged stale in getAgenticSupply / the registry and, under NANO_AGENTIC_STALE_HARNESS_POLICY=refuse, is refused agent-job routing. Non-integer/blank degrades to the default.",
    default: "1",
  },
  NANO_AGENTIC_STALE_HARNESS_POLICY: {
    category: "env",
    name: "NANO_AGENTIC_STALE_HARNESS_POLICY",
    owner: "app/harnessProtocol.ts",
    semantics:
      "How the app treats a stale worker harness (issue #802): 'flag' (default) only marks it stale for observability/drain; 'refuse' additionally withholds its SERVE tokens at enrol so it wins no job leases. Anything other than the exact token 'refuse' is treated as 'flag' so a typo never silently drains the fleet.",
    default: "flag",
  },
  NANO_WORKFORCE_GIT_SHA: {
    category: "env",
    name: "NANO_WORKFORCE_GIT_SHA",
    owner: "app/version.ts",
    semantics:
      "Explicit git SHA override for version reporting on deploys shipped without a .git directory; version derivation reads .git when unset, then falls back to the release-baked build-info.json (issue #925).",
  },
  NANO_AUTO_RETRO: {
    category: "env",
    name: "NANO_AUTO_RETRO",
    owner: "app/retro.ts",
    semantics: "Opt-out toggle for the epic retrospective stage (0/false disables).",
    default: "1",
  },
  NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT: {
    category: "env",
    name: "NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT",
    owner: "app/autoResolveEscalations.ts",
    semantics:
      "Project-level default for the escalation-steward opt-in `autoResolveEscalations` (issue #1357, steward #889): `true` makes every dispatch (feature, plan, converge, delivery graph) that does NOT pass `autoResolveEscalations` explicitly opt in; an explicit `false` still opts out. Any value other than true/1/yes/on is false. Resolved ONLY by `resolveAutoResolveEscalations`, which also yields the `source` (`explicit` | `default`) echoed as `EffectiveSettings.autoResolveEscalationsSource`.",
    default: "false",
  },
  NANO_AUTO_RESOLVE_ESCALATIONS_REPOS: {
    category: "env",
    name: "NANO_AUTO_RESOLVE_ESCALATIONS_REPOS",
    owner: "app/autoResolveEscalations.ts",
    semantics:
      "Repository-scoped defaults for `autoResolveEscalations` (issue #1703): comma/space separated `owner/repo` (on) or `owner/repo=false` entries, case-insensitive. Applies to a dispatch for that repository that does NOT pass `autoResolveEscalations` explicitly, overriding the project default `NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT`; an explicit run choice (including `false`) always wins. Source stays `default`. Unset ⇒ no repository default.",
    default: "",
  },
  NANO_ESCALATION_SLA_TIMEOUT: {
    category: "env",
    name: "NANO_ESCALATION_SLA_TIMEOUT",
    owner: "app/plan.ts",
    semantics: "SLA timeout for an escalation user task (FEEL/ISO-8601 duration).",
  },
  NANO_PR_AGENT_SLA_TIMEOUT: {
    category: "env",
    name: "NANO_PR_AGENT_SLA_TIMEOUT",
    owner: "app/agentSla.ts",
    semantics:
      "SLA timeout for an external agent (service) task before its interrupting boundary timer fires and the process escalates for human attention (ISO-8601 duration). Seeded as the `agentSlaTimeout` process variable at every process start that hosts an external agent task (issue #849): convergence-loop (service.ts `submitPr`), merge-loop (service.ts `startMerge`), feature (feature.ts), plan-fanout (plan.ts), retro (retro.ts), and delivery-graph runs (deliveryRunner.ts). A malformed value falls back to the default. This is the GLOBAL default only: a run may override it per start (issue #1160, `agentSlaTimeout` on the start doors, capped at PT8H) or via a size label — resolved by the ONE `resolveAgentSla` (see TYPE_CONTRACTS.ResolvedAgentSla); never read this key to bound a single run directly.",
    default: "PT2H",
  },
  NANO_PR_AGENT_SLA_TIMEOUT_FEATURE: {
    category: "env",
    name: "NANO_PR_AGENT_SLA_TIMEOUT_FEATURE",
    owner: "app/agentSla.ts",
    semantics:
      "Per-job-type agent SLA default for `senior:feature` (implement-cell) jobs (issue #1336, ISO-8601 duration, capped at PT8H). Beats the global NANO_PR_AGENT_SLA_TIMEOUT for the implement job only; an explicit per-run `agentSlaTimeout` or a size label still wins. Seeded as `implementAgentSlaTimeout` (feature.ts, plan.ts) and mapped into the implement-cell's `agentSlaTimeout`. A malformed value falls back to the default.",
    default: "PT6H",
  },
  NANO_PR_AGENT_CEILINGS: {
    category: "env",
    name: "NANO_PR_AGENT_CEILINGS",
    owner: "app/agentSla.ts",
    semantics:
      "Per-job-type agent ceilings (issue #891): comma/space separated `<job type>=<ISO-8601 duration>` entries (e.g. `senior:plan=PT3H,senior:pr-review=PT90M`), each capped at PT8H. A listed type uses its entry instead of the global NANO_PR_AGENT_SLA_TIMEOUT (and, for `senior:feature`, instead of NANO_PR_AGENT_SLA_TIMEOUT_FEATURE); an explicit per-run `agentSlaTimeout` still wins. A malformed entry is ignored.",
    default: "",
  },
  NANO_PR_AGENT_QUEUE_LIMIT: {
    category: "env",
    name: "NANO_PR_AGENT_QUEUE_LIMIT",
    owner: "app/agentBudgets.ts",
    semantics:
      "Queue budget for an agent job (issue #891, ISO-8601 duration): how long it may wait for a worker before the app raises a capacity escalation. The job is never cancelled. Read on every sweep, so a restart applies it to jobs already waiting. A malformed or zero value falls back to the default.",
    default: "PT1H",
  },
  NANO_PR_AGENT_PROGRESS_LIMIT: {
    category: "env",
    name: "NANO_PR_AGENT_PROGRESS_LIMIT",
    owner: "app/agentBudgets.ts",
    semantics:
      "Progress budget for a claimed agent job (issue #891, ISO-8601 duration): how long it may go without transcript activity or a new WIP checkpoint, or repeat the same tool calls with the same results, before it escalates as no progress. Lease renewals are not progress. A malformed or zero value falls back to the default.",
    default: "PT30M",
  },
  NANO_CAPS_WAIT_TIMEOUT: {
    category: "env",
    name: "NANO_CAPS_WAIT_TIMEOUT",
    owner: "app/plan.ts",
    semantics:
      "Bounded wait (FEEL/ISO-8601 duration) a plan-fanout task may park at the wait-caps-resolved capability barrier before the event-based gateway's timer arm fires and it escalates to an operator. Bounds a permanently-unresolvable capability handle (UnresolvableCapabilityRefError) so it can never silently wedge the epic. A malformed value falls back to the default.",
    default: "P1D",
  },
  NANO_READINESS_POLL_TIMEOUT: {
    category: "env",
    name: "NANO_READINESS_POLL_TIMEOUT",
    owner: "app/readiness.ts",
    semantics:
      "Default bounded timeout (FEEL/ISO-8601 duration) for a ReadinessProbe wait-gate when the probe descriptor declares no poll.timeoutMs. The gate's event-based-gateway timer arm fires after it and escalates, so a probe that never goes green can never wedge a plan. A malformed value falls back to the default.",
    default: "PT30M",
  },
  NANO_READINESS_POLL_EVERY_MS: {
    category: "env",
    name: "NANO_READINESS_POLL_EVERY_MS",
    owner: "workers/readiness-probe/worker.ts",
    semantics:
      "Default interval in milliseconds between ReadinessProbe attempts when the probe descriptor declares no poll.everyMs.",
    default: "15000",
  },
  NANO_APP_DB_URL: {
    category: "env",
    name: "NANO_APP_DB_URL",
    owner: "nano.app.json / DataLayer",
    semantics: "Connection URL for the app SQLite DataLayer.",
  },
  NANOBPMN_BASE_URL: {
    category: "env",
    name: "NANOBPMN_BASE_URL",
    owner: "app/agentGuide.ts",
    semantics:
      "Base URL of the nanobpmn engine REST API (used to derive CAMUNDA_REST_ADDRESS). Resolved by app/enginePreflight.ts resolveEngineAddress; the hosting engine address (NANOBPMN_NODES / PORT) is the fallback before the default.",
    default: "http://localhost:8080",
  },
  NANOBPMN_NODES: {
    category: "env",
    name: "NANOBPMN_NODES",
    owner: "app/enginePreflight.ts",
    semantics:
      "Comma-separated engine node addresses injected by the hosting engine when it launches the app; the first entry is the engine-address fallback after CAMUNDA_REST_ADDRESS / NANOBPMN_BASE_URL (issue #1197).",
  },
  PR_REVIEW_PORT: {
    category: "env",
    name: "PR_REVIEW_PORT",
    owner: "main.ts",
    semantics: "TCP port the app HTTP server binds.",
    default: "3000",
  },
  GITHUB_TOKEN: {
    category: "env",
    name: "GITHUB_TOKEN",
    owner: "app/github.ts",
    semantics: "GitHub API credential the app uses for all GitHub calls.",
    secret: true,
  },
  CAMUNDA_REST_ADDRESS: {
    category: "env",
    name: "CAMUNDA_REST_ADDRESS",
    owner: "app/agentGuide.ts",
    semantics: "Explicit REST address of the engine (overrides NANOBPMN_BASE_URL derivation).",
  },
  CAMUNDA_TOKEN: {
    category: "env",
    name: "CAMUNDA_TOKEN",
    owner: "app/engineAuth.ts",
    semantics:
      "Static bearer token for the engine REST API (nwf extension; not an SDK key). Used only when CAMUNDA_AUTH_STRATEGY is unset/NONE; app/engineAuth.ts maps it to an `Authorization: Bearer` header on the SDK client AND every raw engine fetch (issue #1122).",
    secret: true,
  },
  CAMUNDA_AUTH_STRATEGY: {
    category: "env",
    name: "CAMUNDA_AUTH_STRATEGY",
    owner: "app/engineAuth.ts",
    semantics:
      "Engine auth strategy, read by the Camunda SDK config: NONE | BASIC | OAUTH. Resolved once in app/engineAuth.ts and applied to the SDK client and every raw engine fetch (issue #1122).",
    default: "NONE",
  },
  CAMUNDA_BASIC_AUTH_USERNAME: {
    category: "env",
    name: "CAMUNDA_BASIC_AUTH_USERNAME",
    owner: "app/engineAuth.ts",
    semantics:
      "Login name the engine expects in the Basic credential pair; required when CAMUNDA_AUTH_STRATEGY=BASIC.",
  },
  CAMUNDA_BASIC_AUTH_PASSWORD: {
    category: "env",
    name: "CAMUNDA_BASIC_AUTH_PASSWORD",
    owner: "app/engineAuth.ts",
    semantics:
      "Secret paired with CAMUNDA_BASIC_AUTH_USERNAME to form the Basic Authorization header; never logged.",
    secret: true,
  },
  CAMUNDA_CLIENT_ID: {
    category: "env",
    name: "CAMUNDA_CLIENT_ID",
    owner: "app/engineAuth.ts",
    semantics:
      "Public identifier of this app registered with the identity provider, sent in the client-credentials grant.",
  },
  CAMUNDA_CLIENT_SECRET: {
    category: "env",
    name: "CAMUNDA_CLIENT_SECRET",
    owner: "app/engineAuth.ts",
    semantics:
      "Confidential credential proving the registered client identity during the client-credentials grant; never logged.",
    secret: true,
  },
  CAMUNDA_OAUTH_URL: {
    category: "env",
    name: "CAMUNDA_OAUTH_URL",
    owner: "app/engineAuth.ts",
    semantics:
      "URL of the identity provider token endpoint the SDK POSTs the client-credentials grant to (access tokens are cached and refreshed).",
  },
  CAMUNDA_TOKEN_AUDIENCE: {
    category: "env",
    name: "CAMUNDA_TOKEN_AUDIENCE",
    owner: "app/engineAuth.ts",
    semantics:
      "Audience claim requested for the minted access token; the SDK default applies when unset.",
  },
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: {
    category: "env",
    name: "CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS",
    owner: "app/engineAuth.ts",
    semantics:
      "oca-js HTTP retry budget, read by the SDK itself (nwf never sets it). Named only by app/engineAuth.test.ts as an ambient key that must NOT reach a client built with an explicit env.",
  },
  CAMUNDA_TRANSPORT: {
    category: "env",
    name: "CAMUNDA_TRANSPORT",
    owner: "app/engineAuth.ts",
    semantics:
      "Engine job-worker transport: auto (default — Falcon when the engine offers it, else REST) | falcon | rest. Mapped by app/engineAuth.ts onto oca-js's CAMUNDA_WORKER_TRANSPORT for EVERY auth strategy (issue #1486); the transport the workers actually selected is logged at boot and reported as `workerTransport` on /app/api/version.",
  },
  NANO_WORKFORCE_PERMISSION_ESCALATION: {
    category: "env",
    name: "NANO_WORKFORCE_PERMISSION_ESCALATION",
    owner: "app/agentic/permission-bridge.ts",
    semantics:
      "Per-hire opt-in master switch for the ACP permission-escalation bridge (issue #559, ADR 0056). When on ('1'/'true'/'on'/'yes'), an escalate-policy session/request_permission is bridged to a nano-workforce Tasks-inbox escalation and the operator's Allow/Deny answer is flowed back down the relay as a permission RESOLUTION. Default OFF → yolo auto-allow: no user task, no prompt. A yolo-policy request never reaches the bridge regardless.",
    default: "off",
  },
  NANO_WORKFORCE_OPERATOR_ROLES: {
    category: "env",
    name: "NANO_WORKFORCE_OPERATOR_ROLES",
    owner: "app/identity.ts",
    semantics:
      "Comma-separated role or group names (issue #1189) a verified caller must hold (any of) for the operator-only commands: ack, cancel, cancel-pr, incident retry and admin. Only enforced when Urban auth (OIDC) is enabled; with auth disabled every request is the anonymous single operator, unchanged.",
    default: "operator",
  },
  NANO_WORKFORCE_REPO_GROUPS: {
    category: "env",
    name: "NANO_WORKFORCE_REPO_GROUPS",
    owner: "app/identity.ts",
    semantics:
      'JSON object mapping `owner/repo` (or `owner/*`) to the candidate group of that repo\'s escalation user tasks (issue #1189), e.g. {"nanobpm/*":"nanobpm:nwf"}. Unmapped repos use the `operators` group.',
  },
  NANO_WORKFORCE_REPO_ACCESS_TTL_MS: {
    category: "env",
    name: "NANO_WORKFORCE_REPO_ACCESS_TTL_MS",
    owner: "app/identity.ts",
    semantics:
      "How long (ms) a caller's GitHub repo write-access result is cached by the submit/cancel check (issue #1189).",
    default: "300000",
  },
} as const satisfies Record<string, EnvContract>;

/** The set of declared config-key names — the single typed vocabulary of env keys. */
export type EnvKey = keyof typeof ENV_CONTRACTS;

/** Whether `name` is a declared {@link EnvKey}. A runtime-narrowing guard so a value carried in as
 * a plain string (e.g. a probe descriptor's `credentialEnv`) can be validated against the ONE
 * schema before it is read through {@link readEnv} — an undeclared key is rejected, never read. */
export function isEnvKey(name: string): name is EnvKey {
  return Object.hasOwn(ENV_CONTRACTS, name);
}

/** Every declared env contract, widened to {@link EnvContract} (assignment-widening — no `as`), so
 * callers can read the optional `default`/`rejectedSynonyms`/`secret` fields on any entry. */
export function envContracts(): EnvContract[] {
  const list: EnvContract[] = Object.values(ENV_CONTRACTS);
  return list;
}

/** The declared entry for a key, widened to {@link EnvContract} so callers can read `default`/
 * `rejectedSynonyms` (the `as const satisfies` above keeps each entry's narrow literal type, on
 * which those optional fields don't exist for every member). Assignment-widening — no `as` cast. */
export function envContract(key: EnvKey): EnvContract {
  const entry: EnvContract = ENV_CONTRACTS[key];
  return entry;
}

/** Read a declared env key through the one schema. `key` is a compile-time-checked {@link EnvKey},
 * so a typo or a synonymous key (e.g. the retired `NANO_PR_BASE_URL`) is a TYPE error here — it can
 * never resolve to a silent runtime fallback. Returns the trimmed value, or `undefined` when unset
 * or blank/whitespace (so an explicitly-empty key never yields a malformed value). */
export function readEnv(
  key: EnvKey,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const trimmed = env[key]?.trim();
  return trimmed ? trimmed : undefined;
}

/** Read a declared env key, falling back to its registered `default` (then to `fallback`) when
 * unset/blank. Keeps the default in ONE place — the registry entry — not scattered at call sites. */
export function readEnvOr(
  key: EnvKey,
  fallback = "",
  env: Record<string, string | undefined> = process.env,
): string {
  return readEnv(key, env) ?? envContract(key).default ?? fallback;
}

// ---------------------------------------------------------------------------------------------
// The non-env contracts. These are the shared shapes/types/schemes that parallel slices must
// converge on. Kept alongside the env schema so ONE registry answers "does a contract for X
// already exist?" for every category.
// ---------------------------------------------------------------------------------------------

export const WIRE_CONTRACTS = {
  "relay.produce.processInstanceKey": {
    category: "wire",
    name: "relay.produce.processInstanceKey",
    owner: "app/agentic/families/relay.family.ts",
    semantics:
      "Optional enrichment of the `relay.produce` frame (issue #1874): the harness that activated the job sends the job's owning engine `processInstanceKey`, so the relay scopes the stream's engine reconcile (#1509) from its first frame instead of racing the activation-poll attempt ledger. Read once per stream (the first non-blank value wins). Absent on older workers: the resolver then falls back to the attempt ledger and a keyed `/v2/jobs/search` by jobKey through the ONE `processInstanceOf` seam (app/agentic/element-instance.ts). Consume this ONE field — do not add a synonym.",
    shape: '{ op: "produce", incarnation: number, stream: string, offset: number, chunk: string, processInstanceKey?: string }',
  },
  "relay.produce": {
    category: "wire",
    name: "relay.produce",
    owner: "@nanobpm/agentic/relay",
    semantics:
      "Op-tagged relay control frame a worker terminal chunk producer emits and the hub consumes. The op-tagged shape superseded the legacy positional `{stream, offset, chunk}` frame (nano-ide #234/#236); a producer must emit the op-tagged shape or the hub rejects it as `malformed relay message payload`.",
    shape: '{ op: "produce", incarnation: number, stream: string, offset: number, chunk: string }',
  },
  "claim.snapshot": {
    category: "wire",
    name: "claim.snapshot",
    owner: "app/agentic/families/claim.family.ts (hub consumer); nano-supervisor#63 (producer)",
    semantics:
      "Authoritative reconnect-resync snapshot riding the EXISTING `claim` wire family (wire code 8, nano-ide#542) as a forward-compatible enrichment — the issue #893 resync boundary. A reconnecting supervisor closes its per-instance resync with ONE snapshot frame carrying the full current jobKey set for that instance; the hub validates it (as a snapshot/per-job UNION with a VALIDATED OVERLAP, not an exclusive-or — a both-fields frame is accepted only when BOTH halves validate; the pinned `@nanobpm/agentic` validator predates this variant and requires a non-empty `jobKey`, so the union is validated hub-side until nano-ide versions the shape into the canonical protocol payloads) and calls `ClaimRegistry.replaceInstance(instance, jobKeys)`, dropping every claim the supervisor did NOT re-assert so a `release` lost during a hub outage no longer strands the job. `jobKeys` MAY be the empty ARRAY (the meaningful 'owns nothing now' resync — this is why the producer emits one snapshot per instance INCLUDING empty sets), but every ELEMENT must be a NON-EMPTY string (held to the same bar as the per-job `jobKey`); a present `jobKeys` that is a non-array, has a non-string element, or has an empty-string element is a BROKEN snapshot and is rejected (fail closed), never laundered through the per-job validator. The frame's explicit `instance` is the owning worker, never the connection id. Compatibility: the protocol's structural validators tolerate the extra field, so an older hub ignores it and keeps additive behaviour; a supervisor that never sends a snapshot keeps the pre-#893 additive behaviour. Distinct from the classic per-job claim `{ instance, jobKey }` (the `@nanobpm/agentic` `ClaimPayload`) — consume this ONE shape for the resync boundary, do not re-declare a synonym.",
    shape: '{ instance: string, jobKeys: string[] } — a `claim` (wire code 8) frame whose `jobKeys` array PRESENCE is the discriminant; a UNION with the per-job `{ instance: string, jobKey: string }` (a both-fields frame is accepted only when both halves validate, not an exclusive-or)',
  },
  "io.nanobpm.agentTask.repository": {
    category: "wire",
    name: "io.nanobpm.agentTask.repository",
    owner: "app/repoEnvelope.ts",
    semantics:
      "Repo-provisioning envelope the app emits as a `createInstance` process variable (`repoEnvelopeVars`, app/repoEnvelope.ts) and the c8ctl worker harness consumes to provision an isolated clone — instead of the agent inheriting the worker's launch dir (issue #684). `ref` is the branch checked out: the PR HEAD branch on the PR-based paths (review-round / fix-ci / rebase), or — on the PRE-PR implementation path (feature.bpmn / plan-fanout's `implement-cell`, issue #684; the delivery-graph runner's agent cells, issue #686) — the BASE branch, off which the harness cuts a new feature branch named by the optional `branch.create`. On the PRE-PR path `branch.create` is the deterministic `feat/<task.id>` (emitted for a single-task feature run AND — per issue #776 — the deterministic `feat/<node.id>` for each single-instance delivery-graph agent cell, injected per-cell by `agentNodeRepoEnvelope`/`app/deliveryRunner.ts` so a forgetful agent can never be left committing on the base branch and stranding its run on a non-ff push; the epic plan-fanout's per-slice `feat/<task.id>` differs per MI child and so can't ride the whole-epic seed — instead the `pr.slice-branch` worker — the first step of EACH implement-cell process instance, so the value is instance-local and sibling slices cannot overwrite it — stamps it as a FLAT dotted `io.nanobpm.agentTask.branch.create` process variable (issue #945, derived via the ONE canonical `sliceBranchCreate`), which the harness's `collectEnvelopeFrom` deep-merges with the whole-object seed so a retry re-derives the SAME branch and the durable WIP checkpoint restore matches). On the PR-based paths `branch.create` is set to the PR HEAD branch itself (equal to `ref`, jwulf/c8ctl-plugin-nano#231): without it the harness's base-branch guard treats the checkout as base-like and cuts a throwaway `nano/agent-work/<base>-<run>` fallback, stranding the round's commits OFF the PR; with `ref == create == head` the harness does a no-op `checkout -B <head>` and commits/pushes to the PR head branch. So `branch.create` is present on both the pre-PR and PR-based paths (only a blank/omitted value drops the key). Beyond `{provider,url,ref}`, it carries clone-shaping fields for large monorepos (issue #287): `singleBranch:true` + `filter:\"blob:none\"` (a branch-scoped, blobless partial clone — trees fetched up-front, blobs lazily, no `--depth 1` so the merge-base/3-dot diff stays valid) and an optional `baseRef` (the PR base branch, emitted only when resolvable, so the harness fetches its tip and keeps `origin/<base>` reachable) and a `cloneTimeoutMs` (from `NANO_PR_CLONE_TIMEOUT_MS`, default 600000 = 10 min) that raises the harness's 120s default so a large monorepo's blobless single-branch clone provisions instead of dying at 120s (issue #694). World-restore (issue #324, ADR 0062 Slice 4/5): an optional `sha` — the last durable push-checkpoint — is emitted so a REPLACEMENT activation on a fresh worktree reconstructs the tree to the EXACT pushed SHA (inverting the round's `git push` into `git fetch && git checkout <sha>`), omitted when the PR has no checkpoint yet. The field is named `sha` because that is the field the c8ctl harness's `provisionRepo` reads to drive the checkout — an earlier `commitSha` key was a silent no-op (issue #695). Alongside the `repository` slice the envelope carries a sibling `task.allowPr: true` (issue #770): c8ctl-plugin-nano (≥1.60.2) only resolves the git credential (GITHUB_TOKEN, or the `gh` default) for repo provisioning behind that flag, so every repo-backed envelope sets it or the clone dies with `unable to get password from user`; the repoless path emits no envelope and so no `task`. Gated on c8ctl provisioner support (jwulf/c8ctl-plugin-nano#91, branch-cut guard jwulf/c8ctl-plugin-nano#231). PLACEMENT (issue #882): `branch` is emitted as a TOP-LEVEL sibling of `repository` (and of `task`) under the namespace — the harness `normalizeTaskEnvelope` reads `branch` from the envelope ROOT (`isPlainObject(raw.branch)`), never from `repository.branch`, so the producer must not nest it there (nesting was the #227 two-sides-of-one-contract drift that left `branch.create` silently unread — nanobpm/nano-bpm#1344). The round-trip contract test `app/repoEnvelope.test.ts` pins producer and consumer together.",
    shape:
      'io.nanobpm.agentTask: { repository: { provider: "github", url: string, ref?: string, singleBranch: true, filter: "blob:none", cloneTimeoutMs: number, baseRef?: string, sha?: string }, branch?: { create: string }, task: { allowPr: true }, stopGate?: { enabled: true, maxAttempts: number, tailLines: number, tailBytes: number, jobTypes: string, command?: string } }  — `stopGate` (issue #1947, app/stopGate.ts) is emitted on every repo-backed envelope (`repoEnvelopeVars` and `agentNodeRepoEnvelope`) and the harness gates only the job types listed in `jobTypes`; `branch` is a TOP-LEVEL sibling of `repository` (issue #882): the harness `normalizeTaskEnvelope` reads it from the envelope root (`isPlainObject(raw.branch)`), NOT from `repository.branch`, so the flattened header is `io.nanobpm.agentTask.branch.create` (never `…repository.branch.create`).',
  },
  "io.nanobpm.agentTask.task.repos": {
    category: "wire",
    name: "io.nanobpm.agentTask.task.repos",
    owner: "app/escalationSteward.ts (stewardRepoScope)",
    semantics:
      "Broker-only agent-task envelope (issue #1660): a job variable carrying ONLY `task.repos` (GitHub repo URLs) and no `repository` slice. The c8ctl worker harness installs its per-job `gh` broker for those repos WITHOUT provisioning a clone, cutting a branch, or pushing. Because no clone is requested, `task.allowPr` is NOT set — that flag (see `io.nanobpm.agentTask.repository`) gates the clone credential only and stays required for every repo-backed envelope. The broker runs with the worker's credentials, so the scope is not read-only (the escalation steward files follow-up issues).",
    shape: 'io.nanobpm.agentTask: { task: { repos: string[] } }  — repos are sorted, distinct `https://github.com/<owner>/<repo>` URLs; the key is omitted entirely when none resolve',
  },
  "epicSet.submit": {
    category: "wire",
    name: "epicSet.submit",
    owner: "operations/startEpicSet.ts",
    semantics:
      "Set/batch admission payload POSTed to /actions/start/epic-set (issue #292, slice S2). Submits a whole set of epics plus the inter-epic dependency edges between them in one all-or-nothing call. Each `epics[]` member carries the same per-epic admission inputs as PlanStart (issue|url + baseBranch + allowSharedBase/confirmDefaultBase); each `deps[]` edge declares `consumer` waits for `producer`'s published { package, capabilityRef } capability, both endpoints naming epics in the set. Declared in openapi.yaml as EpicSetStart. S2 admits + STAGES the set into its own FK-free `admitted_epics` / `admitted_plan_deps` (043) — it writes NEITHER `plans` NOR `plan_deps`; slice S3 (lowering) reads that staging to materialize the durable graph, and S4 (visibility) builds on it — consume this ONE shape, do not re-declare a synonym.",
    shape:
      '{ epics: Array<{ issue|url: string, baseBranch: string, allowSharedBase?: boolean, confirmDefaultBase?: boolean }>, deps?: Array<{ consumer: string, producer: string, package: string, capabilityRef: string }> }',
  },
  "X-Nano-Agent-Id": {
    category: "wire",
    name: "X-Nano-Agent-Id",
    owner: "app/declaredAgent.ts (parseDeclaredAgent, consumer); nanobpm/nano-coder (producer)",
    semantics:
      "The OPTIONAL declared agent id request header (issue #2024), e.g. `nano-coder:release-steward`. A self-declared CLAIM, never a credential: recorded as its own `declaredAgent` field on submits (run_submitters.declared_agent), escalation answers (task_completions.declared_agent) and operator commands (operator_actions), shown as 'agent (declared)', and named on GitHub comments nwf posts because of the request. It never fills or overrides `submittedBy`/`answeredBy` and never affects authorization, operator checks, escalation ownership or whether an acceptance counts. An invalid value is ignored with a log warning and never fails the request. Consume this ONE header — do not re-declare a synonym.",
    shape: "X-Nano-Agent-Id: <1-128 chars of [A-Za-z0-9._:/@-]>",
  },
  "world.checkpoint": {
    category: "wire",
    name: "world.checkpoint",
    owner: "app/world/checkpoint.ts",
    semantics:
      "The mind/world checkpoint JOIN shape (issue #324, ADR 0062 Slice 4/5, the WORLD half). At each push the app derives ONE `{commitSha, effectLedger}` and records it in the durable world store (`world_checkpoints`/`world_effects`) AND passes the SAME object to the mind's `session.checkpoint(commitSha, effectLedger)` (Slice 1, `@nanobpm/agentic/session`), so mind + world commit at the SAME per-PR monotonic offset — closing the divergence failure (harness thinks it hasn't pushed but the push landed, or vice-versa). `effectLedger` entries carry a fence idempotency key (push→commit SHA, PR comment→comment id, `gh merge`→merge key); on a re-lease `restoreWorld` inverts the push (`git fetch && git checkout <commitSha>`) then fence-replays the tail so an already-applied effect is skipped, not repeated. Consume this ONE shape from app/world — do not re-declare a synonym.",
    shape: '{ commitSha: string, effectLedger: Array<{ kind: "push"|"pr-comment"|"merge", idempotencyKey: string, description?: string }> }',
  },
  "githubUsage.agentCalls": {
    category: "wire",
    name: "githubUsage.agentCalls",
    owner: "app/githubUsage.ts (validateAgentCall, consumer); jwulf/c8ctl-plugin-nano gh broker (producer)",
    semantics:
      "Batch of agent GitHub-call records the supervisor's `gh` broker POSTs to `/app/api/agentic/github-usage` (operation `ingestGithubAgentCalls`, issue #1345) so the Velocity \"GitHub quota\" panel can attribute the shared user quota to agents by command, job type and host. Authenticated like the other agentic routes: `x-hook-secret` = NANO_AGENTIC_SECRET (falling back to NANO_PR_WEBHOOK_SECRET) when one is set. `command` is a NORMALISED class (`pr view`, `pr checks`, `issue comment`, `api graphql`, `api rest` — `ghCommandClass` in app/githubUsage.ts is the reference normaliser), never raw args. `pool` is the GitHub rate-limit pool spent, per the ONE per-command-class table `ghCommandPool` in app/githubUsage.ts (`core` for `api rest` and REST-backed porcelain such as `run *`, `workflow *`, `release *` except `release list`, `pr diff`; `graphql` by default, including the GraphQL-backed `release list` / `gist list` / `ruleset list`, issue #1429). `cost` is the points spent when the broker knows it (e.g. a GraphQL `rateLimit { cost }` or an `x-ratelimit-used` delta), omitted otherwise (counted, not costed). Each record is validated on its own: a bad record is rejected by index in the response `{accepted, rejected:[{index, error}]}` without breaking the batch. At most 5000 records per batch. Consume this ONE shape — do not re-declare a synonym.",
    shape:
      "{ records: Array<{ ts: string /* ISO */, host: string, worker: string, jobType: string, jobKey?: string, repo?: string, command: string /* normalised class */, pool: string, exitCode: number, rateLimited: boolean, durationMs: number, cost?: number }> } → { accepted: number, rejected: Array<{ index: number, error: string }> }",
  },
  "hostMemory.v1": {
    category: "wire",
    name: "hostMemory.v1",
    owner: "app/hostMemory.ts (validateHostMemorySample, consumer); jwulf/c8ctl-plugin-nano supervisor (producer)",
    semantics:
      "Batch of simultaneous host-memory samples a worker host's supervisor POSTs to `/app/api/agentic/host-memory` (operation `ingestHostMemorySamples`, issue #1824) so Velocity Capacity can show host memory pressure, sampled concurrent worker RSS and swap per host — independent of per-command peak RSS. Worker-authenticated, fail-closed: `x-hook-secret` = NANO_AGENTIC_SECRET (falling back to NANO_PR_WEBHOOK_SECRET); no operator credential. Every field is REQUIRED; a metric the platform cannot read is `null`, never omitted or zeroed. Numbers are finite and nonnegative; byte/count fields are integers. `sampledAt` is UTC ISO (`…Z`), at most 5 min in the future and within the 30-day retention. `pressure` is the normalised `normal`/`warning`/`critical` (or null) and `pressureSource` names the platform signal it came from (required when pressure is set). `workerTreeRssBytes` is the summed RSS of the live worker process trees AT `sampledAt` — an estimate (shared pages count per process); `missingWorkerCount` workers could not be measured. `host` must be an enrolled worker host AND the host of the caller's per-host key (`x-host-key`, operator-provisioned with `npm run host-key:issue` and read from the supervisor config — there is no issuing endpoint; app/hostIdentity.ts, issue #1833); a sample for any other host is rejected. Unknown fields are rejected, so raw commands, paths or PID lists never cross. Duplicates per (host, sampledAt) are ignored; samples for one host must be ≥10s apart; ≤1000 samples per batch. An unsupported `version` is rejected per sample (mixed-version batches keep their v1 samples). The fixture docs/fixtures/host-memory-v1.json is the producer's conformance sample. Consume this ONE shape — do not re-declare a synonym.",
    shape:
      '{ samples: Array<{ version: 1, host: string, sampledAt: string /* UTC ISO */, source: string, totalBytes: number|null, availableBytes: number|null, workerTreeRssBytes: number|null, workerCount: number|null, missingWorkerCount: number|null, swapUsedBytes: number|null, swapInBytesPerSec: number|null, swapOutBytesPerSec: number|null, pressure: "normal"|"warning"|"critical"|null, pressureSource: string|null }> } → { accepted: number, duplicates: number, rejected: Array<{ index: number, error: string }> }',
  },
  DeliveryGraph: {
    category: "wire",
    name: "DeliveryGraph",
    owner: "app/deliveryGraph.ts",
    semantics:
      "The agent-authored delivery graph (ADR 0005, slice S0) — the SINGLE agent-facing artifact for a heterogeneous, partly-human, cross-repo delivery runbook, crossing the ingest boundary as DATA (a JSON DAG, never an executable artifact). Declared in openapi.yaml as `DeliveryGraph`; ingest validates the SHAPE there and the SEMANTICS (acyclicity, edge integrity, fact resolution) in the pure `validateDeliveryGraph` (`app/deliveryGraph.ts`). Nodes each name a `kind` from a CLOSED allowlist (`agent`/`wait`/`human`/`connector` — Decision 1/2, the trust boundary) plus their typed `emits[]`; edges name DISCOVERED facts (Decision 3) — `from` is a bare `<nodeId>` or a qualified `<nodeId>.<fact>`. Later slices (compiler/dispatch/execution) build on this ONE shape — consume it, do not re-declare a synonym.",
    shape:
      '{ name?: string, nodes: Array<{ id: string, kind: "agent"|"wait"|"human"|"connector", emits?: Array<{ name: string, type: "string"|"number"|"boolean"|"artifact"|"version"|"url", description?: string }>, agent?: { jobType: string, prompt?: string }, wait?: ReadinessProbe, human?: { formKey?: string, prompt?: string }, connector?: { target: string, dedupeKey?: string, payload?: object } }>, edges?: Array<{ from: string, to: string }> }',
  },
  "deliveryGraph.compose.fill": {
    category: "wire",
    name: "deliveryGraph.compose.fill",
    owner: "pages/delivery-graphs/mount.js",
    semantics:
      "The INBOUND reuse-fill host-bridge message that loads a saved `DeliveryGraph` JSON into the Delivery Graphs COMPOSE App-View textarea (`#dg-json`) — issue #523, epic #519 S4. The compose mount (consumer) registers a same-origin `window` `message` listener for this shape and routes it through its single `fillComposer()` seam; the producer is the Library App-View **Reuse** action (#523), which posts it across the App-View iframe boundary (the INBOUND twin of the existing OUTBOUND `nano-navigate` DI-preview bridge). The filesystem **Import** control (#524) is NOT a producer of this message — it lives in the same compose mount and fills directly through `fillComposer()`, no cross-frame hop. The `type` string is exported ONCE as `DG_COMPOSE_FILL_MESSAGE` from pages/delivery-graphs/mount.js — the Reuse producer imports it, never re-declares a synonym.",
    shape: '{ type: "nano-delivery-graph-compose-fill", graphJson: string, token?: string }',
  },
  "deliveryGraph.compose.fill.ack": {
    category: "wire",
    name: "deliveryGraph.compose.fill.ack",
    owner: "pages/delivery-graphs/mount.js",
    semantics:
      "The ACK half of the reuse-fill host-bridge message (issue #645). The compose App-View posts it back UP to the host — relayed across to the Library sibling App-View by the Urban App-View relay (nano-ide #518) — the moment it has actually filled `#dg-json` from a `deliveryGraph.compose.fill`. It exists to make the Library's success toast EARNED, not optimistic: the Library shows \"✓ Loaded…\" ONLY on this ack (matching its correlation `token`) and a clear \"Couldn't reach the composer\" on a short timeout, closing the #645 false-positive-toast defect. Its `token` echoes the producer's fill `token` so a stale ack from a prior Reuse can't complete a newer one. The `type` string is exported ONCE as `DG_COMPOSE_FILL_ACK_MESSAGE` from pages/delivery-graphs/mount.js — the Library consumer imports it, never re-declares a synonym.",
    shape: '{ type: "nano-delivery-graph-compose-fill-ack", token: string | null }',
  },
  "nano.navigate.ack": {
    category: "wire",
    name: "nano.navigate.ack",
    owner: "pages/delivery-graphs/mount.js",
    semantics:
      "The host's acknowledgment of a `nano-navigate` (issue #645). \"Preview generated DI\" posts `nano-navigate` UP to the console (forwarded to the host explorer by the Urban App-View relay, nano-ide #518), but the host does not synchronously confirm it navigated — so the old \"✓ Opening…\" toast printed right after the post claimed success even when the message was dropped (standalone, no relay, a console that never navigated). The compose view now treats Preview as fire-to-host with a bounded budget: a NEUTRAL in-progress status, resolved to \"✓ Opened…\" ONLY on this same-origin ack from the parent for the matching `target`, or to \"Couldn't reach the console explorer\" on a short timeout. Consumed same-origin from `window.parent`; the `type` string is `NANO_NAVIGATE_ACK_MESSAGE` in pages/delivery-graphs/mount.js.",
    shape: '{ type: "nano-navigate-ack", target: string }',
  },
  "deliveryGraph.library.import.submit": {
    category: "wire",
    name: "deliveryGraph.library.import.submit",
    owner: "operations/importToLibrary.ts",
    semantics:
      "Filesystem-import request body POSTed to /actions/delivery-graph/library/import (issue #524, epic #519 S5). Declared in openapi.yaml as `ImportToLibrarySubmit`; the compose App-View's `<input type=file accept=.json>` reads the picked file's text client-side and POSTs it here as the raw `graphJson` string. The door validates + compiles it through the SAME `parseAndCompileText` pipeline preview/stage/save use, then persists `source: imported` — an uncompilable graph is a clean 400 and NOTHING is written. Its `name` defaults to the imported graph's own `name`; an explicit `name` overrides it (an unnamed graph with no override is a clean 400 — the library id is name-derived). Related to but DISTINCT from `SaveToLibrarySubmit` (which is graphJson-OR-digest and needs no required file text); consume this ONE shape across the openapi edge, the door, and the compose mount — do not re-declare a synonym.",
    shape: "{ graphJson: string, name?: string, description?: string }",
  },
  "transcript.permission": {
    category: "wire",
    name: "transcript.permission",
    owner: "@nanobpm/agentic/transcript",
    semantics:
      "The `permission` transcript-event envelope (issue #559) modelling ACP's `session/request_permission`, decoded by the ONE parser (`parseTranscriptEvent`) and folded by the ONE fold (`deriveView`) in `@nanobpm/agentic/transcript` (the shared package; nano-workforce imports it directly, issue #620). Two phases share the `kind:\"permission\"` discriminant, distinguished by `phase`. A REQUEST carries a stable `callId` (pairs the resolution back, like tool-call/tool-result), the producer-tagged `policy` (\"escalate\" = must ask a human, \"yolo\" = auto-allowed), the offered `options` (a NON-EMPTY array of ACP `{optionId,name,kind}` where kind is allow-once/allow-always/reject-once/reject-always — the decoder rejects a missing or empty `options`), and optional `toolName`/`title`/`reason`. A RESOLUTION carries the same `callId`, the chosen `optionId`, a boolean `allowed`, and optional `by` provenance (operator/auto). deriveView surfaces these as `DerivedPermission` (paired by callId) on `DerivedView.permissions` and `DerivedTurn.permissions`. The cockpit-render and escalation-bridge slices CONSUME this exact wire shape — do not re-declare a synonym.",
    shape:
      '{ nwfTranscriptEvent: 1, kind: "permission", phase: "request", callId: string, policy: "escalate"|"yolo", options: [{ optionId: string, name: string, kind: "allow-once"|"allow-always"|"reject-once"|"reject-always" }, ...Array<{ optionId: string, name: string, kind: "allow-once"|"allow-always"|"reject-once"|"reject-always" }>], toolName?: string, title?: string, reason?: string } | { nwfTranscriptEvent: 1, kind: "permission", phase: "resolution", callId: string, optionId: string, allowed: boolean, by?: "operator"|"auto" }',
  },
  "transcript.lifecycleClose": {
    category: "wire",
    name: "transcript.lifecycleClose",
    owner: "app/agentic/families/relay.family.ts",
    semantics:
      "The harness's job-end `phase:\"close\"` transcript `lifecycle` event (issue #710, harness half jwulf/c8ctl-plugin-nano#150) — the closing twin of the `phase:\"open\"` RELAY_OPEN_CHUNK the harness emits at relay-session open. The harness emits it on the job's instance-scoped `composeStreamId(instance, jobKey)` relay stream (issue #738) through agentic's own `encodeTranscriptEvent` (never hand-rolled), right before `job.complete`/`job.fail` and AFTER draining its outbound relay buffer, so it is the deterministic \"all this job's bytes are here, it is done\" signal. The app recognizes it in `isTerminalLifecycleChunk` (relay.family.ts) to `completeStream()` — flush the durable past-session transcript and release job⇄instance correlation — at job-completion time, fixing the truncated-tail defect where the flush waited for a supersede/disconnect. `close` is NOT a core agentic `LifecycleEvent` phase (the contract's phases are open|completed|exited); the app decodes it via an ADDITIVE `mergeTranscriptVocab` extension (`RELAY_TERMINAL_VOCAB`) that maps it onto the terminal `completed` phase — never a forked wire shape, and scoped to the relay job-end detector so the cockpit derive (CORE vocab) keeps the close chunk byte-faithful. The `close` trigger is ADDITIVE: supersede + disconnect remain as fallbacks and the `state.completed` guard keeps a close-then-disconnect (or duplicate close) idempotent. Consume this ONE marker — do not re-declare a synonym or a second job-end signal.",
    shape: '{ nwfTranscriptEvent: 1, kind: "lifecycle", phase: "close" }',
  },
  "transcript.readUrl": {
    category: "wire",
    name: "transcript.readUrl",
    owner: "app/agentic/transcript-url.ts",
    semantics:
      "The proxy-safe single-stream transcript READ URL (issue #744): `GET <base>/app/api/agentic/transcripts?stream=<id>&from=<n>` — the stream id rides a QUERY value, NEVER a path segment, because the Nano Console gateway proxy peels one percent-encoding layer before the app routes: an encoded slash (%2F) in a PATH segment arrives as a real / and splits a slash-bearing worker-instance id (`34:<instance>/<jobKey>`) into an extra segment, so the legacy `GET /app/api/agentic/transcripts/{stream}` route 404s behind the proxy (the cockpit past-session replay rendered empty). The path form stays served for back-compat and is proxy-safe ONLY for the slash-free `job:<jobKey>` ids it is seeded with (the worker-emitted `transcriptUrl` = `transcriptUrlBaseFor()` + `jobStream()`, a bare concatenation, must remain resolvable both directly and behind the proxy). ONE builder: `transcriptReadUrlFor()` in app/agentic/transcript-url.ts, served by ONE canonical read (`readSingleTranscript` in app/agentic/transcript-read.ts) shared by both routes; the browser adapter pages/cockpit/mount.js carries a hand-maintained twin (it cannot import server modules). Never put a stream id in a path segment again — do not re-declare a synonym scheme.",
    shape: "GET <transcriptsEndpoint>?stream=<percent-encoded stream id>[&from=<non-negative integer offset>] → AgenticTranscriptData | ErrorBody",
  },
  "agentTask.agentDefinition": {
    category: "wire",
    name: "agentTask.agentDefinition",
    owner: "resources/processes/*.bpmn + app/deliveryGraphCompiler.ts",
    semantics:
      "The engine-native AgentTask marker (issue #745, umbrella #746 — Camunda 8.10 parity). Every `senior:*` agent service task carries `<zeebe:agentDefinition agentType=\"external\" />` INSIDE its `<bpmn:extensionElements>`, COEXISTING with the existing `<zeebe:taskDefinition type=\"senior:*\"/>` dispatch verb (the verb stays, per #464). The marker makes the element eligible for engine-native AgentInstance minting by the worker harness (jwulf/c8ctl-plugin-nano#194): the harness mints Create/Update/Complete AgentInstance/AgentHistory records against the pinned engine (`@nanobpm/engine-wasm` 0.8.6, broker REST, SDK) while the element still emits its NORMAL `senior:*` job. `agentType=\"external\"` means the agent runs OUTSIDE the engine (a remote fleet worker), not an engine-embedded model call. This is the PRODUCER half; the durable AgentInstance/AgentHistory it mints is read back by the Cockpit historical view via `searchAgentInstanceHistory` (the CONSUMER half — see the `agentTask.historyRead` contract; the read path landed on `@nanobpm/urban`'s EngineClient in urban 0.93 / nanobpm/nano-ide#563). It is authored in the hand-written BPMN semantic model, NOT the generated `<bpmndi:…>` DI, and survives `npm run layout` untouched. The class is EVERY agent service task the app generates (issue #884): the hand-authored corpus AND every delivery-graph-compiler `agent` cell. The compiler emits the marker on EVERY cell and — per the resolved \"Decide\" half of #884 (Option (a), PR #886 review) — NO base-prompt link: the hand-authored process prompts are process-specific contracts (they require process variables and a `feat/<task.id>` branch the generic compiled cell never supplies), so a compiled cell is deliberately prompt-LESS and steered by its per-node `appendPrompt` alone. `npm run check:agent-definitions` (scripts/check-agent-definitions.ts, in CI) gates BOTH producers: it scans the compiled output with the prompt-keyed `agentTaskTypesMissingExternalMarker` AND the prompt-link-independent `externalAgentTaskTypesMissingMarker` (an agent task is keyed by its `<rank>:<task>` colon-form type alone, so a marker regression on a prompt-less cell cannot hide). Add the marker to a NEW `senior:*` agent task — never a second/synonym marker element.",
    shape: '<zeebe:agentDefinition agentType="external" /> (sibling of <zeebe:taskDefinition> in a senior:* service task\'s extensionElements)',
  },
  "agentTask.autoSubscribe": {
    category: "wire",
    name: "agentTask.autoSubscribe",
    owner: "resources/processes/*.bpmn",
    semantics:
      "The `--auto` opt-OUT marker (issue #779, harness jwulf/c8ctl-plugin-nano#235). The ONE agentic-task signal the harness `--auto` reconciliation scans is `<zeebe:agentDefinition agentType=\"external\" />` (the `agentTask.agentDefinition` marker) — it replaces the legacy `linkName=\"prompt\"` / header dual signal so both sides converge on a single convention. This marker is the escape hatch: a `<zeebe:property name=\"io.nanobpm.agentTask.autoSubscribe\" value=\"false\" />` INSIDE an agent task's `<bpmn:extensionElements>` declares the task is EXCLUDED from `--auto` auto-discovery and is served ONLY by a worker that explicitly subscribes (`--job-type <type>` / a profile capability). Absence of the marker (or any value other than the literal string `\"false\"`) means the task auto-subscribes as normal — opt-out is explicit and fail-safe. The `zeebe:property` is INERT to the engine (no runtime/behaviour change, no migration). Authored in the hand-written BPMN semantic model, NOT the generated `<bpmndi:…>` DI, and survives `npm run layout` untouched. The scan helper `agentTaskTypesOptedOutOfAuto(xml)` in app/agentic/vocab/job-types.ts is the ONE reader of this marker (mirrors `agentTaskTypesMissingExternalMarker`); a CI guard asserts its shape/placement. Use THIS one marker to opt a task out — never a second/synonym opt-out property.",
    shape: '<zeebe:properties><zeebe:property name="io.nanobpm.agentTask.autoSubscribe" value="false" /></zeebe:properties> (the <zeebe:property> nested in a <zeebe:properties> wrapper inside a senior:* agent service task\'s <bpmn:extensionElements> — a bare <zeebe:property> directly under extensionElements is NOT the accepted shape; see SPEC.md)',
  },
  "agentTask.historyRead": {
    category: "wire",
    name: "agentTask.historyRead",
    owner: "app/agentic/agent-history.ts",
    semantics:
      "The engine-native AgentInstance/AgentHistory READ path (issue #745/#747, umbrella #746 — the CONSUMER half of the PRODUCER `agentTask.agentDefinition` marker). The Cockpit HISTORICAL transcript + per-turn/instance metrics are sourced from the engine read model through the SINGLE engine-read seam — `@nanobpm/urban`'s `EngineClient.searchAgentInstances`/`searchAgentInstanceHistory`/`getAgentInstance` (added in urban 0.93 / nanobpm/nano-ide#563; the escalation's option (a) — NO `orchestration-cluster-api-js` fork / no second broker-REST client, so the testkit serves the same reads from the `@nanobpm/engine-wasm/readmodel` engine; operations/agentHistoryEndpoints.test.ts reads a completed external agent job back through both endpoints). ONE narrow reader (`AgentHistoryReader`) + ONE projection (`listAgentInstances`/`readAgentHistory`) in app/agentic/agent-history.ts, served by `GET /agentic/agent-instances` + `GET /agentic/agent-instances/{agentInstanceKey}/history`. Correlation keys are the AGENT-INSTANCE / PROCESS-INSTANCE / ELEMENT-INSTANCE keys (the same #544 per-occupancy element-instance handle the relay correlation uses) — NEVER the slash-bearing `job:<jobKey>` relay stream id, so the #744 gateway-proxy bug class is moot for settled history. The token-granular relay stays the LIVE overlay only (settled history = engine, live tail = relay). Advisory read-only (ADR 0056): it observes the engine read model, never activates/completes a job or gates a sequence flow. The wire shapes (`AgentInstance`/`AgentInstanceList`/`AgentHistoryRecord`/`AgentHistory` + the metrics shapes) are declared in openapi.yaml and reuse the `@nanobpm/agentic/transcript` parity conversation grammar the transcript store already models. Consume this ONE read path — do not add a second agent-history client or a synonym endpoint.",
    shape: "GET /agentic/agent-instances[?processInstanceKey&rootProcessInstanceKey&elementId&status] → AgentInstanceList; GET /agentic/agent-instances/{agentInstanceKey}/history[?role&loopIteration&elementInstanceKey] → AgentHistory",
  },
  "deliveryGraph.workerResult": {
    category: "wire",
    name: "deliveryGraph.workerResult",
    owner: "app/deliveryGraph.ts",
    semantics:
      "The delivery-graph worker-completion RESULT envelope (issue #863) — the canonical set of variable names a fleet worker (agent/connector) or an escalation completion returns on a delivery node's job, which the deliveryGraph compiler declares node-LOCAL on the node's subProcess (and clears on retry) so a parallel node never overwrites a sibling's result and a retry never reads a stale one. Three sibling sets, all exported from app/deliveryGraph.ts (the validator's home, so the reserved-fact-name set derives from them without an import cycle): `AGENT_RESULT_LOCAL_VARS` (status/summary/question/output/error/pr/prUrl/pullRequest/branch/commits/exitCode/next_steps/issue/completed/pushed/truncated/agentCheckpoint/transcriptUrl/delta/approved/findings/commentUrl/hasDeviations/slicesMet/slicesReduced/slicesNotVerified/deviationsRaised/deviationsUnraised, plus the prompt-contract outputs adopted/goalMet/dependsOn/adversarialFindings/adversarialSummary/adversarialMinor/scopeBlocked/scopeBlockReason/tasks/result/conflicts/failing/note, plus the self-reported `friction` notes captured in-body by `pr.capture-friction`, issue #1104), `CONNECTOR_RESULT_LOCAL_VARS` (connectorOutcome/connectorDedupeKey/connectorDetail), and `ESCALATION_LOCAL_VARS` (decision/value/escalationNote — the escalation-completion controls; the retry-guidance note is `escalationNote`, NOT the plain `note`, which is a plan.md WORKER result field that would otherwise be fed back as operator guidance on a note-less retry). These are job-completion outputs and escalation-form variables, NOT message payloads, so the scalar-only message-envelope rule does not apply (array-typed fields like dependsOn/tasks/conflicts/failing are legal here). A new worker/escalation result field MUST be added to the matching set here — never re-declared as a synonym list in the compiler or a worker — or it leaks to the shared root scope.",
    shape:
      "AGENT_RESULT_LOCAL_VARS: readonly string[] (28 base + 12 prompt-contract outputs + friction); CONNECTOR_RESULT_LOCAL_VARS: readonly ['connectorOutcome','connectorDedupeKey','connectorDetail']; ESCALATION_LOCAL_VARS: readonly ['decision','value','escalationNote']",
  },
} as const satisfies Record<string, WireContract>;

export const TYPE_CONTRACTS = {
  ReleaseGateMode: {
    category: "type",
    name: "ReleaseGateMode",
    owner: "app/deferredFollowUp.ts",
    semantics:
      "The per-repo release-gate policy for open deferred follow-ups (issue #1359): `approval` (the default: block the release on a release-approval human task) | `notes` (list them under Known limitations in the release notes). Resolved ONLY by `releaseGateMode` (app/deferredFollowUp.ts) from NANO_RELEASE_GATE_MODES; unlisted repos and unknown values fall back to `approval`, repo match case-insensitive. Consumed by app/releaseGate.ts. Every release path must reuse this resolver; do not add a second resolver or a synonym vocabulary.",
    module: "app/deferredFollowUp.ts",
  },
  ConflictStrategy: {
    category: "type",
    name: "ConflictStrategy",
    owner: "app/conflictStrategy.ts",
    semantics:
      "The per-repo policy for bringing a PR up to date with its base (issue #1537, #1626): `merge` (merge the base in, normal push, never a force-push) | `rebase` (rebase in place, force-push with lease). Resolved ONLY by `resolveConflictStrategy` / `resolveKnownConflictStrategy` (precedence NANO_CONFLICT_STRATEGY setting > DEFAULT_CONFLICT_STRATEGIES seed > base requires linear history > `merge`). On an unknown or failed detection `resolveConflictStrategy` falls back to `merge`, whereas `resolveKnownConflictStrategy` fails closed and returns `null` (so `behindBaseRemedy.ts` skips update-branch rather than risk a forbidden merge commit), seeded per run as the `conflictStrategy` + `conflictStrategyBrief` process variables (`conflictStrategyVars`, service.ts) and rendered for agents by the ONE `renderConflictStrategyBrief` — which, for fork PRs, fetches the base through the base-repository `nano-base` remote and passes `--repo` to `gh`. Agents never choose the strategy and a job result cannot override it. Do not add a second resolver, a parallel brief, or a synonym vocabulary.",
    module: "app/conflictStrategy.ts",
  },
  NormalizedIssueIntent: {
    category: "type",
    name: "NormalizedIssueIntent",
    owner: "app/issueIntent.ts",
    semantics:
      "The ONE dependency-aware delivery intent shape (issue #1578, epic #1576): input `{ name, repository, baseBranch, issues: (number | { issue, id?, after? })[] }`, normalized by `parseIssueIntent` into `{ name, repository, baseBranch, issues: NormalizedIntentIssue[] }` where each entry carries its canonical `issue` number, `owner/repo#N` `ref`, optional `alias`, original input `path`, and resolved ascending de-duplicated `after` predecessor issue numbers (ALL must have merged). A number reference addresses an issue number, a string reference an alias; array order implies no dependency. Pure parse, no graph, no I/O. Every consumer (lowering, CLI, API) must import this shape and `parseIssueIntent` from app/issueIntent.ts; do not define a competing intent shape or a second parser.",
    module: "app/issueIntent.ts",
  },
  IssueIntentErrorCode: {
    category: "type",
    name: "IssueIntentErrorCode",
    owner: "app/issueIntent.ts",
    semantics:
      "The stable diagnostic-code vocabulary for an invalid issue-dependency intent (issue #1578, epic #1576), carried in `IssueIntentError { code, path, issue?, message }` by `IssueIntentResult` when `ok` is false. Codes: not_object | unknown_field | invalid_name | invalid_repository | invalid_base_branch | empty_issues | too_many_issues | invalid_entry | invalid_issue_number | invalid_alias | duplicate_issue | duplicate_alias | invalid_after | too_many_predecessors | invalid_ref | ambiguous_ref | unknown_ref | duplicate_predecessor | self_dependency | cycle. `path` is a JSON-path-like input location (e.g. `issues[3].after[1]`). Consumers branch on `code`, never on message text; extend this union rather than adding a synonym vocabulary.",
    module: "app/issueIntent.ts",
  },
  ToolResourceParse: {
    category: "type",
    name: "ToolResourceParse",
    owner: "app/toolResources.ts",
    semantics:
      "The ONE parse of a Bash TOOL_RESULT's terminal `nano.toolResources.v1` OBJECT (issue #1552): `measured` (allowlisted wallUs/userUs/systemUs/maxRssBytes + cpuUs = user + system), `unmeasured` with a distinct reason (absent | unknown_version | malformed — never zero), or `not_applicable` for non-Bash items. Shared by the compute cockpit and projection; RSS peaks combine with max, never sum.",
    module: "app/toolResources.ts",
  },
  ResolvedAgentSla: {
    category: "type",
    name: "ResolvedAgentSla",
    owner: "app/agentSla.ts",
    semantics:
      "A run's EFFECTIVE agent SLA `{ timeout, source }` (issue #1160): `timeout` an ISO-8601 duration seeded as `agentSlaTimeout`, `source` an `AgentSlaSource` (`explicit` | `label:<name>` | `type:<jobType>` | `default`) seeded as `agentSlaSource`. Produced ONLY by `resolveAgentSla`/`agentSlaForJobType` (precedence explicit > SIZE_LABEL_AGENT_SLA label > per-job-type default (NANO_PR_AGENT_SLA_TIMEOUT_FEATURE) > NANO_PR_AGENT_SLA_TIMEOUT; explicit values validated by `parseAgentSlaOverride`, capped at MAX_AGENT_SLA_OVERRIDE), persisted per run in `run_agent_sla` (app/runAgentSla.ts), echoed as `EffectiveSettings.agentSla`, and named in the SLA escalation via `describeAgentSlaSource`. Do not add a second SLA resolver or a synonym source vocabulary.",
    module: "app/agentSla.ts",
  },
  AgentFrictionNote: {
    category: "type",
    name: "AgentFrictionNote",
    owner: "app/friction.ts",
    semantics:
      "One entry of the OPTIONAL `friction` array in the canonical agent result every `senior:*` job writes to `AGENT_RESULT_FILE` / `report_outcome` (issue #1101): `{ what, turnsLost?, surface, suggestedFix?, targetRepo? }`, `surface` one of `FIX_SURFACES`. One shape for every job type (no per-job variant). Validated + redacted by `parseFrictionNotes`, captured from the propagated `friction` process variable by `captureFrictionFromJob` (the record worker after each agent task; idempotent by hash(processInstanceKey, note)) into `friction_self_reports`, and read by the collector as the `self_reported` signal kind. The prompt paragraph asking for it is the ONE `FRICTION_NOTES_PROMPT` in app/frictionNotes.ts.",
    module: "app/friction.ts",
  },
  ReadBudget: {
    category: "type",
    name: "ReadBudget",
    owner: "app/agentHistoryRead.ts",
    semantics:
      "The ONE mutable byte/page budget for bounded Agent History reads (issue #1553): `{ remainingBytes, remainingPages, exhausted }`, built by `readBudget`. Shared across several reads (e.g. the friction sweep's per-run reads) to bound them together; `exhausted` flags any read the budget or page ceiling cut short. Every consumer (friction and future compute) uses this shape, never a parallel budget.",
    module: "app/agentHistoryRead.ts",
  },
  PagedRead: {
    category: "type",
    name: "PagedRead",
    owner: "app/agentHistoryRead.ts",
    semantics:
      "The result of the ONE canonical paged read `readPaged`/`readAgentHistory` (issue #1553): `{ items, stop, resumeAfter, pages, bytes, error? }`, `stop` one of `complete`/`budget`/`error`. A partial read's `resumeAfter` is always a safe cursor (may re-see, never skips); resume by passing it as `startAfter` plus the held items as `seen` (a Map lets `onDuplicate: replace` charge only the size delta).",
    module: "app/agentHistoryRead.ts",
  },
  IssueLabellingProposal: {
    category: "type",
    name: "IssueLabellingProposal",
    owner: "app/issueLabelling.ts",
    semantics:
      "One agent-proposed classification of a GitHub issue (issue #896): `{ repo, issue, labels[], confidence (0..1), rationale, duplicateOf? }`. The issue-labelling agent returns these as DATA; the host validates (label allowlist, deny-list, cap, confidence threshold, claim fence) before any write. The planned pre-plan classifier gate (#242) must reuse this shape rather than invent a second issue-classification verdict.",
    module: "app/issueLabelling.ts",
  },
  PermissionPolicy: {
    category: "type",
    name: "PermissionPolicy",
    owner: "@nanobpm/agentic/transcript",
    semantics:
      "The role's permission policy a `permission` transcript-event REQUEST is tagged with (issue #559): `\"escalate\"` (a human must be asked — cockpit renders an Allow/Deny prompt, the escalation bridge raises a user task) vs `\"yolo\"` (auto-allowed, never prompts). Exported from `@nanobpm/agentic/transcript` alongside the shared permission contract types (`PermissionOption`, `PermissionOptionKind`, `PermissionRequestEvent`, `PermissionResolutionEvent`, and the derived `DerivedPermission` surface on `DerivedView`/`DerivedTurn`). The cockpit-render and escalation-bridge siblings IMPORT these — they must not reinvent a divergent permission shape or a synonym policy enum.",
    module: "@nanobpm/agentic/transcript",
  },
  BlackboardEntry: {
    category: "type",
    name: "BlackboardEntry",
    owner: "app/blackboard.ts",
    semantics:
      "The snake_case, agent-facing view of a blackboard entry — the HTTP-hook boundary shape every caller and agent consumes. Both the read and write halves import this ONE definition.",
    module: "app/blackboard.ts",
  },
  PlanDep: {
    category: "type",
    name: "PlanDep",
    owner: "app/plan.ts",
    semantics:
      "One INTER-epic dependency edge (issue #292): dependent epic `plan_key` waits for producer epic `depends_on_plan_key`, gated by the producer's `{ package, capability_ref }` capability descriptor. This ONE row shape backs BOTH the durable `plan_deps` table (materialized by planner lowering S3) AND its FK-free admission-staging twin `admitted_plan_deps` (staged by the S2 door). Set admission (S2), planner lowering (S3), and operator visibility (S4) all import it from app/plan.ts — no re-declared synonym.",
    module: "app/plan.ts",
  },
  SessionCheckpoint: {
    category: "type",
    name: "SessionCheckpoint",
    owner: "app/world/checkpoint.ts",
    semantics:
      "The mind/world checkpoint contract shape (issue #324, ADR 0062 Slice 4/5). `{ commitSha, effectLedger }` — the ONE type both the world marker (recorded in `world_checkpoints`/`world_effects`) and the mind checkpoint (Slice 1's `session.checkpoint`) derive from, so a single derivation feeds both halves and they cannot diverge. Its `effectLedger` is `Effect[]` (the fence-keyed irreversible-action ledger). The world half imports it from app/world; when Slice 1's harness-side `@nanobpm/agentic/session` lands it MUST reuse this shape, not re-declare a synonym.",
    module: "app/world/checkpoint.ts",
  },
  DurableResumeRegistry: {
    category: "type",
    name: "DurableResumeRegistry",
    owner: "app/durableResume.ts",
    semantics:
      "The `durable-resume` ENROLMENT GATE (issue #325, ADR 0062 Slice 5/5, the INTEGRATION slice). `durable-resume` is a worker attribute declared at enrolment (ADR 0056 §7 — capability gates enrolment, NEVER the routing token `network.role#seat`), recorded per worker instance in `worker_durable_resume` (migration 052). The enrol door (`operations/enrolAgenticWorker.ts`) records it via `recordEnrolment`; `app/prProjection.ts` consults `fleetSupportsDurableResume` before emitting the world-restore `commitSha` (the `io.nanobpm.agentTask.repository` envelope) so a re-leased `senior:pr-review` round RESUMES only on a participating fleet and gracefully DEGRADES (redriven from scratch) otherwise. Consume this ONE module for the durable-resume gate — do not re-declare a synonym or read the flag off a second store.",
    module: "app/durableResume.ts",
  },
  HarnessProtocolRegistry: {
    category: "type",
    name: "HarnessProtocolRegistry",
    owner: "app/harnessProtocol.ts",
    semantics:
      "The durable registry of per-worker advertised harness protocol version (issue #802), over `worker_harness_protocol` (migration 107) through the RAD `Table<T>` surface — mirroring {@link DurableResumeRegistry}. `harness-protocol` is a worker ATTRIBUTE advertised at enrolment (ADR 0056 §7 — capability gates enrolment, NEVER the routing token `network.role#seat`), recorded per worker instance by `recordEnrolment` from the enrol door (`operations/enrolAgenticWorker.ts`); a MISSING version is first-class STALE. It is the ONE shared source consumed by enrolment (record), supply (`getAgenticSupply` staleness verdict) and registry reporting (`computeRegistryReport` → `staleWorkers`, which folds a non-empty stale set into the overall red drain signal). The bounded `protocolsFor(instances)` read scopes to the live presence keys via a single `WHERE instance IN (…)` query — never an N+1 per-worker `findOne`. Consume this ONE module for the harness-protocol gate — do not re-declare a synonym or read the version off a second store.",
    module: "app/harnessProtocol.ts",
  },
  FeatureFlags: {
    category: "type",
    name: "FeatureFlags",
    owner: "app/featureFlags.ts",
    semantics:
      "A feature run's resolved merge-intent flags (issue #1041) — `{ converge, autoMerge, humanApproval }`, resolved from the optional caller `FeatureFlagInput` by the ONE resolver `resolveFeatureFlags`, shared by the API door (operations/startFeature.ts) and the MCP door (app/mcpStart.ts). Implication chain `humanApproval ⇒ autoMerge ⇒ converge`: a flag set `true` implies its prerequisites; a prerequisite explicitly set `false` contradicts it and throws `ContradictoryFeatureFlagsError` (never resolved by dropping a `true`). Both doors import this — do not re-declare a synonym flag shape or a second resolver.",
    module: "app/featureFlags.ts",
  },
  ProcessObservation: {
    category: "type",
    name: "ProcessObservation",
    owner: "app/retroObservations.ts",
    semantics:
      "One typed process HYPOTHESIS the `senior:retro` agent feeds forward to the ProcessOS domain-signal plane (issue #85, PR #1447): `{ observation, role, classHint, scope, evidence[], candidateAction, confidence, origin }`. `role` is the closed `PROCESS_ROLES` vocabulary (`knowledge`|`claim`|`constraint`|`defect`|`handoff`|`decision`|`note`; unknown maps to `note` via `mapRole`), `scope` a flat generic `Record<string, string|number|boolean>` (never an app `kind`), and `origin` is always `RETRO_OBSERVATION_ORIGIN` (`agent-retro`) so the plane treats it as an unmeasured prior, never measured evidence. Parsed (absent-safe, capped at `MAX_OBSERVATIONS`) from the retro result's optional `processObservations[]` and persisted to `plan_retro_observations` by app/retroObservations.ts. Any other producer or consumer of process observations must import this ONE shape and its role vocabulary — do not re-declare a synonym observation type or a second role enum.",
    module: "app/retroObservations.ts",
  },
  LoweredIssueIntent: {
    category: "type",
    name: "LoweredIssueIntent",
    owner: "app/issueIntentGraph.ts",
    semantics:
      "The issue-dependency intent lowered to a canonical `DeliveryGraph` (issue #1579): `{ graph, sources, handles }` — every issue N uses `buildIssueLifecycle` with ids `issue-N-open|land|merged`, each predecessor's merged exit feeds the consumer's entry, and `sources` maps every generated node id back to its intent `{ issue, path, role }`. Built by `lowerIssueIntent`; previewed (pure, same compiler as raw graphs) by `previewIssueIntent`. Projections and doors consume this ONE shape.",
    module: "app/issueIntentGraph.ts",
  },
  IssueIntentPreviewError: {
    category: "type",
    name: "IssueIntentPreviewError",
    owner: "app/issueIntentGraph.ts",
    semantics:
      "One `previewIssueIntent` rejection (issue #1579): `{ code, path, issue?, message, graphPath? }` — a parser code (`parseIssueIntent`) or a compiler/policy rejection (`graph_invalid` / the policy code) mapped back to the intent input path and issue, with the generated-graph path kept in `graphPath` and its stable graph code in `graphCode`.",
    module: "app/issueIntentGraph.ts",
  },
  IssueIntentPlan: {
    category: "type",
    name: "IssueIntentPlan",
    owner: "app/issueIntentPlan.ts",
    semantics:
      "The compact agent-readable plan of an issue-dependency intent (issue #1580): name, counts, roots, leaves, per-issue predecessors and logical depth, depth groups, the deterministic longest dependency chain (ties to the smallest issue number) and the approval-relevant side effects, all as bounded lists (`{ items, total, truncated }`). Compiled XML and the expanded graph are omitted unless requested. On failure `planIssueIntent` returns bounded `IssueIntentPreviewError`s plus a correction `hint`. Doors that show an intent plan import this ONE projection.",
    module: "app/issueIntentPlan.ts",
  },
  IssueLifecycleIds: {
    category: "type",
    name: "IssueLifecycleIds",
    owner: "app/sequenceIssues.ts",
    semantics:
      "The explicit node ids of ONE issue's issue-to-merge lifecycle built by `buildIssueLifecycle` (issue #1577): `{ open, land, merged }` — the PR-opening agent, the converge-merge connector, and the merged wait. Caller-supplied so each graph author picks a collision-free scheme. Dependency-aware graph authoring and `sequenceIssues` both import this ONE shape — never re-derive lifecycle node ids by string convention.",
    module: "app/sequenceIssues.ts",
  },
  IssueLifecycleInput: {
    category: "type",
    name: "IssueLifecycleInput",
    owner: "app/sequenceIssues.ts",
    semantics:
      "The input to the ONE canonical lifecycle builder `buildIssueLifecycle` (issue #1577): `{ ids, issue: { planKey, repo }, predecessors, baseBranch? }` — predecessors are node ids AND-joined before the agent (a dependency passes its predecessor's `mergedExit`, never its PR-open entry). Sequential (`sequenceIssues`) and dependency-graph authors both pass this shape — do not add a parallel lifecycle builder or synonym input type.",
    module: "app/sequenceIssues.ts",
  },
  IssueLifecycle: {
    category: "type",
    name: "IssueLifecycle",
    owner: "app/sequenceIssues.ts",
    semantics:
      "The output of `buildIssueLifecycle` (issue #1577): `{ nodes, edges, entry, mergedExit, prRef }` — successors wire from `mergedExit`, predecessors target `entry`, so a caller can chain (sequence) or fan in/out (diamond dependencies) lifecycles with identical gate semantics. The ONE issue-to-merge lifecycle shape — extend it here, never re-declare it.",
    module: "app/sequenceIssues.ts",
  },
} as const satisfies Record<string, TypeContract>;

export const CAPABILITY_URL_CONTRACTS = {
  blackboard: {
    category: "capability-url",
    name: "blackboard",
    owner: "app/blackboard.ts",
    semantics:
      "Per-plan blackboard side-channel. The per-plan token IS the credential; it rides the query string so the agent GET/POSTs the exact string it was handed with no header assembly. The base is `NANO_WORKFORCE_BASE_URL` (one env contract), never hardcoded.",
    scheme: "<NANO_WORKFORCE_BASE_URL>/app/api/hooks/blackboard?token=<token>",
  },
} as const satisfies Record<string, CapabilityUrlContract>;

/** Every contract, across all categories — the flat list the reconciliation pass and CI check walk. */
export function allContracts(): Contract[] {
  return [
    ...Object.values(ENV_CONTRACTS),
    ...Object.values(WIRE_CONTRACTS),
    ...Object.values(TYPE_CONTRACTS),
    ...Object.values(CAPABILITY_URL_CONTRACTS),
  ];
}

/** All names deliberately retired as synonyms of a live env contract, mapped to the canonical name
 * that replaced them. A read of any synonym is a CI failure — the #223 phantom-fallback failure
 * mode, guarded categorically. */
export function rejectedEnvSynonyms(): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of envContracts()) {
    for (const syn of c.rejectedSynonyms ?? []) out.set(syn, c.name);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Near-duplicate DECLARATION detection — the write-time / declare-time guard. Given a proposed new
// contract, is there an EXISTING one that is the same thing under a different name (a synonym), or a
// contradicting one (same name, different semantics/owner)? Surfaced to the writer so a duplicate is
// caught at authoring time, not at runtime.
// ---------------------------------------------------------------------------------------------

/** A near-duplicate finding between a proposed declaration and an existing registry contract. */
export interface DeclarationConflict {
  /** `synonym`: same category + equivalent semantics under a different name (two names, one thing).
   *  `contradiction`: same name but different semantics/owner (one name, two meanings).
   *  `rejected-synonym`: the proposed name is a retired synonym of a live env contract. */
  readonly kind: "synonym" | "contradiction" | "rejected-synonym";
  readonly proposedName: string;
  readonly existingName: string;
  readonly detail: string;
}

/** Normalise free-text semantics to a comparable token bag: lowercased, punctuation stripped,
 * short stopwords dropped. Deliberately crude — it only needs to catch "two names for one value". */
function semanticTokens(text: string): Set<string> {
  const STOP = new Set([
    "the", "a", "an", "of", "to", "for", "and", "or", "is", "it", "this", "that", "with",
    "on", "in", "at", "by", "as", "per", "its", "so", "one", "value", "used", "use",
  ]);
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

/** Jaccard overlap of two token bags (0..1). */
function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

/** The semantics-overlap threshold above which two DIFFERENTLY-named contracts of the same category
 * are flagged as probable synonyms. Tuned to be advisory (surface for a human/agent decision), not a
 * hard gate. */
export const SYNONYM_THRESHOLD = 0.6;

/** Detect near-duplicate declarations of `proposed` against `existing` (defaults to the registry).
 * Returns every conflict found so a writer sees synonyms AND contradictions AND rejected synonyms. */
export function detectDeclarationConflicts(
  proposed: { category: ContractCategory; name: string; semantics: string },
  existing: Contract[] = allContracts(),
): DeclarationConflict[] {
  const out: DeclarationConflict[] = [];
  const rejected = rejectedEnvSynonyms();
  if (proposed.category === "env" && rejected.has(proposed.name)) {
    out.push({
      kind: "rejected-synonym",
      proposedName: proposed.name,
      existingName: rejected.get(proposed.name) ?? "",
      detail: `'${proposed.name}' is a retired synonym of '${rejected.get(proposed.name)}'; reuse the canonical key, do not reintroduce the fallback.`,
    });
  }
  const proposedTokens = semanticTokens(proposed.semantics);
  for (const c of existing) {
    if (c.name === proposed.name) {
      if (c.category === proposed.category && overlap(proposedTokens, semanticTokens(c.semantics)) < SYNONYM_THRESHOLD) {
        out.push({
          kind: "contradiction",
          proposedName: proposed.name,
          existingName: c.name,
          detail: `'${proposed.name}' already exists (owner ${c.owner}) with different semantics; reconcile before redeclaring.`,
        });
      }
      continue;
    }
    if (c.category !== proposed.category) continue;
    if (overlap(proposedTokens, semanticTokens(c.semantics)) >= SYNONYM_THRESHOLD) {
      out.push({
        kind: "synonym",
        proposedName: proposed.name,
        existingName: c.name,
        detail: `'${proposed.name}' looks semantically equivalent to existing '${c.name}' (owner ${c.owner}); reuse it instead of authoring a synonym.`,
      });
    }
  }
  return out;
}
