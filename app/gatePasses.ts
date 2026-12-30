// nano-workforce — Wave, capability, wait and promotion gate passes.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { type MessageSubscriptionSearchItem, WAVE_MERGED_MESSAGE } from "./activationPasses.ts";
import { CAPS_RESOLVED_MESSAGE, type CapabilityNeed, capabilityGateKey, capabilityNeedToProbeInput, capabilityTaskBarrierKey, type ResolvedCapability, renderResolvedDepsBrief, UnresolvableCapabilityRefError } from "./capabilityNeed.ts";
import { derivePlanDelivery } from "./deliveryPasses.ts";
import { type EngineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { featureRunsTracking } from "./feature.ts";
import { coalesceTitle, ensurePromotionPr, fetchDefaultBranch } from "./github.ts";
import { capabilityGates, inboundPlanDeps, plans, planTaskNeeds, planTasks } from "./plan.ts";
import { inheritedPriority, withRunStart } from "./priority.ts";
import { derivePromotionState, isEpicIntegrationBranch, isPromotable, promotionPrBody, promotionPrTitle } from "./promotion.ts";
import { parsePr } from "./prParse.ts";
import { prsTracking, submitPr } from "./prSubmit.ts";
import { abandonClosedPr, classifyWaveTarget } from "./prTermination.ts";
import { defaultProbeExec, type ProbeExec, probeOnce, type ReadinessProbe, readinessPollEvery, readinessTimeout } from "./readiness.ts";
import { MAX_ROUNDS, now } from "./serviceConfig.ts";
import { deriveWaitGate } from "./waitGate.ts";
import { waveMergeTargets } from "./waves.ts";


/** Is the plan-fanout instance `processKey` right now parked at `wait-wave-merged` with an OPEN
 * (`CREATED`) subscription correlated on `planKey`? Reads the engine's Camunda-8
 * `/v2/message-subscriptions/search` (the same raw-REST search surface `pollIncidents`/
 * `pollJobActivation` use). Returns `true` (open — safe to release), `false` (no open subscription —
 * the token is either upstream of the wait or has already passed through it), or `null` (transport
 * unhappy / unparseable body — "unknown", so the caller neither publishes nor acts on a guess and
 * simply retries next tick). This is the load-bearing check that makes the barrier level-triggered:
 * we only ever publish `wave-merged` into a subscription we've observed OPEN, so a signal can never
 * be dropped into the void (the #262 wedge) nor buffered to trip a *later* wave's barrier. */
async function waveMergedSubscriptionOpen(
  base: string,
  headers: EngineHeaderSource,
  processKey: string,
  planKey: string,
): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/message-subscriptions/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({
        filter: {
          processInstanceKey: processKey,
          messageName: WAVE_MERGED_MESSAGE,
          messageSubscriptionState: "CREATED",
        },
        page: { limit: 20 },
      }),
    });
    if (!res.ok) return null; // engine unhappy → "unknown", retry next pass
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[] };
    // Re-filter defensively in case the engine ignores a filter field: an OPEN (`CREATED`)
    // subscription for the `wave-merged` message, correlated on THIS plan key, is the barrier we may
    // publish into. Every field must be PRESENT and match explicitly — we never default a
    // missing/null `messageName`, `correlationKey`, or `messageSubscriptionState` to its expected
    // value. Doing so would treat an unverifiable item as OPEN and re-introduce the exact #262
    // failure class (publishing into a subscription we never confirmed open, buffering a message that
    // trips a later wave's barrier). An item that omits a field is "unknown", so we simply don't
    // match it: a false negative only costs a retry next pass, whereas a false positive is a wedge.
    // State is compared case-insensitively so a future casing tweak can't silently drop the match.
    return (body.items ?? []).some(
      (it) =>
        it.messageName === WAVE_MERGED_MESSAGE &&
        it.correlationKey === planKey &&
        typeof it.messageSubscriptionState === "string" &&
        it.messageSubscriptionState.toUpperCase() === "CREATED",
    );
  } catch (err) {
    console.error(`[poller] wave-merged subscription ${planKey}: ${err}`);
    return null; // transport threw → "unknown", retry next pass
  }
}

/** Wave-merge barrier poll pass (issue #262). After `record-wave` hands off a wave that has a
 * successor, the plan-fanout instance eventually parks at the `wait-wave-merged` catch event and
 * `plans.gate_wave` records that wave's index. Here we reconcile, on EVERY pass and idempotently,
 * the external GitHub fact "every OPENED PR in that wave has MERGED" against the engine fact "is
 * there an OPEN `wait-wave-merged` subscription for this plan right now?", publishing `wave-merged`
 * (correlated on the plan key) to release the next wave's implementation whenever BOTH hold.
 *
 * This is deliberately LEVEL-triggered, not the old single-shot edge trigger. The gate is armed at
 * wave handoff — long before the token traverses `select-wave → trial-merge (a slow agent job) →
 * … → wait-wave-merged` and opens the subscription. If the wave's PRs merged while the token was
 * still upstream, the old code published its one `wave-merged` into NO open subscription (dropped)
 * AND cleared `gate_wave`, so it never republished and the epic wedged forever once the token
 * finally arrived (#262). We fix the class:
 *   • We publish ONLY when {@link waveMergedSubscriptionOpen} confirms the token is parked at the
 *     wait — never into the void — so a merged-before-arrival wave simply waits, and a later pass
 *     (once the token arrives) republishes and correlates.
 *   • We NEVER clear `gate_wave` here. `record-wave` owns its lifecycle (it re-arms it to the next
 *     wave, or clears it to `null` on the final wave), so a signal published into the void can't
 *     strand the gate, and double-advance is guarded by the open-subscription check — which, by the
 *     handoff ordering, always matches the wave whose wait is currently open — not by a premature
 *     clear. A wave whose tasks all ended `blocked`/`skipped` (no opened PR to wait on) has an empty
 *     merge-target set and so is treated as merged; `record-wave` advances it on the next pass. */
export async function pollWaveGatesImpl(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  base: string,
  headers: EngineHeaderSource,
) {
  for (const plan of await plans(data).all()) {
    const gateWave = plan.gate_wave;
    if (gateWave == null) continue;
    const planKey = plan.plan_key;
    try {
      let allMerged = true;
      const tasks = await planTasks(data).find({ plan_key: planKey });
      for (const prKey of waveMergeTargets(tasks, gateWave)) {
        const sample: { owner?: string | null } = {};
        const state = await classifyWaveTarget(data, prKey, token, sample);
        if (state === "closed") {
          // Self-heal (#352): a wave-target PR closed on GitHub WITHOUT merging (abandoned /
          // superseded / perpetually conflicting) can never reach `merged`, so it must NOT keep the
          // barrier armed forever. Retire it through the canonical abandon writer — flipping the
          // `plan_tasks` row terminal so it drops out of `waveMergeTargets` and the epic read model —
          // and treat it as non-blocking: the wave completes on its surviving merged members. This is
          // the wave-gate reach of the SAME abandon path the merge stage uses for a closed member.
          const abandoned = await abandonClosedPr(
            data,
            prKey,
            "wave-target PR was closed on GitHub without merging — reconciling terminal so the wave gate can advance",
            { expectedOwner: sample.owner },
          );
          if (!abandoned) {
            // PR #1791 review: a resubmission replaced the observed run — the member is live again.
            allMerged = false;
            break;
          }
          console.log(`[poller] wave-target closed without merging -> ${prKey}`);
          continue;
        }
        if (state === "pending") {
          allMerged = false;
          break;
        }
      }
      if (!allMerged) continue; // wave not landed yet → leave the gate armed, retry next pass
      // The wave has landed on GitHub. Release the barrier ONLY if the token is actually parked at
      // `wait-wave-merged` (an OPEN subscription for this plan): otherwise publishing would be a
      // silent no-op that the old code paired with a gate clear — the edge-triggered wedge (#262).
      if (!plan.process_key) continue; // no instance key to correlate against yet
      const open = await waveMergedSubscriptionOpen(base, headers, plan.process_key, planKey);
      if (open !== true) continue; // not parked here yet / already released / unknown → NEVER clear the gate; retry next pass
      await engine.publishMessage({ name: WAVE_MERGED_MESSAGE, correlationKey: planKey, variables: {} });
      console.log(`[poller] wave ${gateWave} merged -> ${planKey}`);
    } catch (err) {
      console.error(`[poller] wave-gate ${planKey}: ${err}`);
    }
  }
}

/** The readiness-gate process id (`resources/processes/readiness-gate.bpmn`) the capability reconciler
 * starts one instance of per unresolved need — the durable, bounded, resumable wait that escalates to
 * an operator if the capability never ships (#258). Single source of truth for the string. */
const READINESS_GATE_PROCESS_ID = "readiness-gate";

/** Generic sibling of {@link waveMergedSubscriptionOpen}: is `processKey` right now parked at a catch
 * event with an OPEN (`CREATED`) subscription for `messageName` correlated on `correlationKey`? The
 * capability barrier (`wait-caps-resolved`) uses this to stay level-triggered exactly like the
 * wave-merge barrier — we publish `caps-resolved` ONLY into a subscription we've observed open, so a
 * signal is never dropped into the void nor buffered to trip a later task's barrier. Returns `true`
 * (open — safe to release), `false` (no open subscription), or `null` (transport unhappy / unparseable
 * — "unknown", retry next pass). Every field must be present and match explicitly (an item omitting a
 * field is "unknown", not a match) — a false negative only costs a retry, a false positive is a wedge.
 *
 * Unlike the wave-merge barrier (one subscription per plan, correlated on `planKey`), the capability
 * barrier opens ONE subscription PER TASK (each on its own `<planKey>:<taskId>` key), so a single
 * plan-fanout instance can have MANY `caps-resolved` subscriptions open at once. We therefore scope the
 * search server-side by `correlationKey` too — filtering only on process + message could return a page
 * of sibling tasks' subscriptions that overflows the page limit and omits THIS task's, a false negative
 * that wedges the gate forever. The client-side re-filter below is retained defensively. */
export async function messageSubscriptionOpen(
  base: string,
  headers: EngineHeaderSource,
  /** Scope to one instance; `null` searches every instance (the correlation key alone identifies it). */
  processKey: string | null,
  messageName: string,
  correlationKey: string,
): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/message-subscriptions/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({
        filter: { ...(processKey != null ? { processInstanceKey: processKey } : {}), messageName, correlationKey, messageSubscriptionState: "CREATED" },
        page: { limit: 50 },
      }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[] };
    return (body.items ?? []).some(
      (it) =>
        it.messageName === messageName &&
        it.correlationKey === correlationKey &&
        typeof it.messageSubscriptionState === "string" &&
        it.messageSubscriptionState.toUpperCase() === "CREATED",
    );
  } catch (err) {
    console.error(`[poller] caps-resolved subscription ${correlationKey}: ${err}`);
    return null;
  }
}

/** The gate timeout (ISO-8601) seeded onto every capability readiness-gate. A capability need carries
 * no per-probe poll policy, so the bound is always the env/default (`NANO_READINESS_POLL_TIMEOUT`,
 * else 30m) — derived from readiness.ts's ONE place so it can't drift from the worker's local budget. */
function capabilityGateTimeout(env: Record<string, string | undefined>): string {
  return readinessTimeout({ kind: "capability", target: "" } satisfies ReadinessProbe, env);
}

function capabilityGatePollEvery(env: Record<string, string | undefined>): string {
  return readinessPollEvery({ kind: "capability", target: "" } satisfies ReadinessProbe, env);
}

/** Capability-edge reconcile pass (issue #289). The host half of the "consumer readiness edge":
 * plan-fanout's per-task fan-out parks at the `wait-caps-resolved` message barrier for any task that
 * declared cross-repo capability `needs` (049_plan_task_needs.sql). Here we reconcile, on EVERY pass
 * and idempotently, each such parked task against the external fact "has every one of its needed
 * capabilities shipped as a published `pkg@version`?", publishing `caps-resolved` (correlated on the
 * per-task barrier key) with the late-bound resolved-dependencies brief to release the agent whenever
 * ALL its needs resolve.
 *
 * The bounded/durable/resumable WAIT is NOT re-implemented here — it lives in the EXISTING
 * `readiness-gate` process (#258), which we start exactly once per need (recording its instance key on
 * `capability_gates.process_key`) so a capability that never ships escalates to an operator instead of
 * wedging the epic. This pass only (a) starts those gates and (b) performs a single DETERMINISTIC
 * provenance lookup per unresolved need (`probeOnce`, the gate's OWN matcher, reused verbatim — never a
 * second poll loop) to capture the resolved `pkg@version` for the late-bind. All state is durable in
 * `capability_gates`, so a host restart re-derives the picture from the DB: it never re-starts a gate,
 * never re-probes a resolved need, and — being level-triggered on the open subscription — never
 * re-publishes into a released barrier.
 *
 * Concurrency correctness (issue #289 §4, inherited from #274): an unrelated upstream release during
 * the wait does NOT resolve the edge (the provenance predicate matches only the capability-bearing
 * version) and does NOT spin an agent (this pass uses the deterministic lookup only — the gated
 * empirical `verifyCommand` fallback lives solely in the gate's worker, never here, so it can never
 * fire per unrelated release). */
export async function pollCapabilityGatesImpl(
  data: DataLayer,
  engine: EngineClient,
  base: string,
  headers: EngineHeaderSource,
  exec: ProbeExec = defaultProbeExec(),
  env: Record<string, string | undefined> = process.env,
) {
  const gateTable = capabilityGates(data);
  const probeTimeout = capabilityGateTimeout(env);
  const probePollEvery = capabilityGatePollEvery(env);
  for (const plan of await plans(data).all()) {
    const planKey = plan.plan_key;
    const processKey = plan.process_key;
    if (!processKey) continue; // no instance key to correlate the barrier against yet
    const needRows = await planTaskNeeds(data).find({ plan_key: planKey });
    if (needRows.length === 0) continue;
    // Group needs by consuming task — a task's barrier releases ONCE, fanning in ALL its needs.
    const needsByTask = new Map<string, CapabilityNeed[]>();
    for (const n of needRows) {
      const list = needsByTask.get(n.task_id) ?? [];
      list.push({
        capabilityRef: n.capability_ref,
        package: n.package,
        ...(n.verify_command ? { verifyCommand: n.verify_command } : {}),
      });
      needsByTask.set(n.task_id, list);
    }
    for (const [taskId, needs] of needsByTask) {
      const barrierKey = capabilityTaskBarrierKey(planKey, taskId);
      try {
        // Only reconcile a task whose fan-out is actually parked at `wait-caps-resolved` (an OPEN
        // subscription): otherwise publishing would be a signal into the void (the #262 wedge class).
        const open = await messageSubscriptionOpen(base, headers, processKey, CAPS_RESOLVED_MESSAGE, barrierKey);
        if (open !== true) continue; // not parked here yet / already released / unknown → retry next pass

        const resolved: ResolvedCapability[] = [];
        let allResolved = true;
        for (const need of needs) {
          const gateKey = capabilityGateKey(planKey, taskId, need.capabilityRef, need.package);
          let row = await gateTable.findOne({ gate_key: gateKey });

          // Shape the need into the readiness-gate's probe input. A handle that names no owner/repo
          // releases source is un-pollable — record it so the operator sees the wedge, and treat the
          // need as unresolved (it can only clear once the handle is corrected on a re-plan).
          let probeInput: ReturnType<typeof capabilityNeedToProbeInput>;
          try {
            probeInput = capabilityNeedToProbeInput(need, { planKey, taskId, probeTimeout, probePollEvery });
          } catch (err) {
            if (err instanceof UnresolvableCapabilityRefError) {
              if (!row) {
                await gateTable.insert({
                  gate_key: gateKey,
                  plan_key: planKey,
                  task_id: taskId,
                  capability_ref: need.capabilityRef,
                  package: need.package,
                  status: "pending",
                  resolved_artifact: null,
                  process_key: null,
                  created_at: now(),
                  updated_at: now(),
                });
              }
              console.error(`[poller] capability-gate ${gateKey}: ${err.message}`);
              allResolved = false;
              continue;
            }
            throw err;
          }

          // First sighting: record the gate row so we start it exactly once and survive a restart.
          if (!row) {
            await gateTable.insert({
              gate_key: gateKey,
              plan_key: planKey,
              task_id: taskId,
              capability_ref: need.capabilityRef,
              package: need.package,
              status: "pending",
              resolved_artifact: null,
              process_key: null,
              created_at: now(),
              updated_at: now(),
            });
            row = await gateTable.findOne({ gate_key: gateKey });
          }

          // Start the EXISTING durable readiness-gate exactly once (bounded wait + operator escalation
          // if the capability never ships). Idempotent: guarded on `process_key`, so a restart never
          // double-starts. A start failure is non-fatal — we retry the start next pass.
          if (row && !row.process_key) {
            try {
              const { processInstanceKey } = await engine.createInstance({
                processDefinitionId: READINESS_GATE_PROCESS_ID,
                variables: {
                  gateKey: probeInput.gateKey,
                  probeTimeout: probeInput.probeTimeout,
                  probePollEvery: probeInput.probePollEvery,
                  onTimeout: probeInput.onTimeout,
                  probe: probeInput.probe,
                },
              });
              await gateTable.update(gateKey, { process_key: processInstanceKey, updated_at: now() });
              row.process_key = processInstanceKey;
            } catch (err) {
              console.error(`[poller] capability-gate ${gateKey} start: ${err}`);
            }
          }

          // Already resolved on an earlier pass → reuse the pinned artifact (never re-probe).
          if (row && row.status === "resolved" && row.resolved_artifact) {
            resolved.push({ capabilityRef: need.capabilityRef, resolvedArtifact: row.resolved_artifact });
            continue;
          }

          // One deterministic provenance lookup (NOT a wait loop): has the capability shipped?
          // Catch per need (issue #1141 review): a permanent ProbeUnobservableError on one need must
          // not skip reconciling (gate start + probe) the remaining needs of this task.
          let result: Awaited<ReturnType<typeof probeOnce>>;
          try {
            result = await probeOnce(probeInput.probe, exec, env);
          } catch (err) {
            console.error(`[poller] capability-gate ${gateKey} probe: ${err}`);
            allResolved = false;
            continue;
          }
          const artifact = result.bind?.resolvedArtifact;
          if (result.ready && artifact) {
            await gateTable.update(gateKey, { status: "resolved", resolved_artifact: artifact, updated_at: now() });
            resolved.push({ capabilityRef: need.capabilityRef, resolvedArtifact: artifact });
          } else {
            allResolved = false;
          }
        }

        // Fan-in: release the task ONLY when every need resolved. The brief pins each
        // `capabilityRef → pkg@version` into the agent's prompt (late-bind, issue #289 §3).
        if (allResolved && resolved.length === needs.length) {
          const resolvedDepsBrief = renderResolvedDepsBrief(resolved);
          await engine.publishMessage({
            name: CAPS_RESOLVED_MESSAGE,
            correlationKey: barrierKey,
            variables: { resolvedDepsBrief },
          });
          console.log(`[poller] capabilities resolved -> ${barrierKey} (${resolved.length})`);
        }
      } catch (err) {
        console.error(`[poller] capability-gate ${barrierKey}: ${err}`);
      }
    }
  }
}

/** Sentinel status fed to `deriveDelivery` for a `plan_tasks.pr_key` whose `pull_requests` row is
 * missing (DB desync). It is deliberately non-terminal and not `merged`, so a dangling PR counts as
 * in-flight — never a false-positive `landed` from a silently-dropped slice. */
export const MISSING_PR_STATUS = "missing";

/** Idempotent read-model pass (issue #292 slice S4): project each DEPENDENT epic's inter-epic gate
 * state onto its `plans` row so the epic index/detail views can show — as flat columns — which
 * producer/package a parked dependent is blocked on, its poll cadence + escalation deadline, and the
 * bound `pkg@version` once green. Mirrors `pollDelivery`: joins each plan against its inbound
 * `plan_deps` edges (the S1 read API) and stamps the pure `deriveWaitGate` (app/waitGate.ts) result,
 * writing only when the projection actually changes so a steady-state pass is a no-op. Read-only over
 * the state S1–S3 produce — it NEVER touches admission, scheduling, or `plan.status`.
 *
 * A ROOT epic (no inbound edge) derives `{ null, null }` — no wait-gate; any stale projection left by
 * a prior edge (e.g. an edge later removed) is cleared defensively so the read model never keeps a
 * phantom gate. */
export async function pollWaitGate(data: DataLayer) {
  // Preload every plan_tasks row once per pass and group by plan_key, so deriving each plan's
  // fanned-out signal below is a map lookup rather than a per-plan `planTasks(data).find` (avoids
  // an N+1 that would double this pass's DB work alongside the per-plan `inboundPlanDeps` lookup).
  const wavesByPlanKey = new Map<string, number[]>();
  for (const t of await planTasks(data).all()) {
    if (t.wave == null) continue;
    const list = wavesByPlanKey.get(t.plan_key) ?? [];
    list.push(t.wave);
    wavesByPlanKey.set(t.plan_key, list);
  }
  for (const plan of await plans(data).all()) {
    try {
      const edges = await inboundPlanDeps(data, plan.plan_key);
      // `plans.current_wave` was retired (epic #412); `deriveWaitGate` only consumes its
      // NULL-ness (proof the epic's fan-out began). Derive that at read time: an epic has fanned out
      // iff it has ≥1 levelized `plan_tasks` row (a wave assigned). The value's magnitude is never
      // surfaced here — the epic index/detail read the display `current_wave` off the
      // `plan_wave_label`/`plan_read_model` VIEWs — so any non-null (the frontier's min wave) is
      // faithful for the gate's "has this epic ever fanned out?" test.
      const assignedWaves = wavesByPlanKey.get(plan.plan_key) ?? [];
      const current_wave = assignedWaves.length > 0 ? Math.min(...assignedWaves) : null;
      const { wait_gate, wait_gate_label } = deriveWaitGate(edges, {
        status: plan.status,
        current_wave,
        bound_artifacts: plan.bound_artifacts,
        created_at: plan.created_at,
      });
      if (plan.wait_gate !== wait_gate || plan.wait_gate_label !== wait_gate_label) {
        await plans(data).update(plan.plan_key, {
          wait_gate,
          wait_gate_label,
          updated_at: now(),
        });
      }
    } catch (err) {
      console.error(`[poller] wait-gate ${plan.plan_key}: ${err}`);
    }
  }
}

/** The feature runs whose PRs land on an epic's integration branch: its joined members (issue #1409),
 *  the standalone follow-ups LINKED to it (issue #1298 — dispatched while the epic ran, so they inherit
 *  `epic/*` as base without joining), and the auto-accept follow-ups started onto it (they keep their
 *  `auto-accept` ledger status, so only their dispatch stamp proves the launch; a deduplicated launch,
 *  stamped `not started: …`, started nothing), plus any dispatched follow-up targeting the branch. All must be seen after promotion, or their commits strand
 *  on `epic/*`.
 *
 *  A candidate counts only while its CURRENT run still targets the epic's integration branch: a restart
 *  re-seeds the run's base and PR (app/feature.ts), so a follow-up restarted on `main` no longer lands
 *  on `epic/*`, and its later PR must not reset the epic's promotion. The run must also be in the epic's
 *  repository, since an unrelated repo may use the same `epic/*` branch name. */
export async function epicLinkedRunKeys(data: DataLayer, epicKey: string): Promise<string[]> {
  const plan = await plans(data).get(epicKey);
  const base = plan?.base_branch;
  if (!plan || !base) return [];
  const candidates = new Set<string>();
  for (const m of await data.table<{ feature_key: string; epic_key: string }>("epic_member_runs", "feature_key").find({ epic_key: epicKey })) candidates.add(m.feature_key);
  for (const f of await data.table<{ issue_ref: string; epic_key: string; status: string }>("followups", "issue_ref").find({ epic_key: epicKey })) {
    if (f.status === "dispatched") candidates.add(f.issue_ref);
  }
  // A descendant of a standalone follow-up inherits `epic/*` as base without an `epic_key` (only a
  // member's harvest links to the epic), so dispatched follow-ups targeting the branch count too.
  for (const f of await data.table<{ issue_ref: string; status: string; base_branch: string | null }>("followups", "issue_ref").find({ base_branch: base, status: "dispatched" })) candidates.add(f.issue_ref);
  type Decision = { decision: string; followup_issue: string | null; dispatched_at: string | null; dispatch_error: string | null; base_branch: string | null };
  for (const d of await data.table<Decision>("auto_accept_decisions", "pr_key").find({ decision: "accept", base_branch: base })) {
    if (d.followup_issue && d.dispatched_at && !d.dispatch_error?.startsWith("not started:")) candidates.add(d.followup_issue);
  }
  const keys: string[] = [];
  for (const key of candidates) {
    const run = await featureRunsTracking(data).get(key);
    // Same repository too (case-insensitively, as GitHub names are; the branch stays case-sensitive):
    // `epic/*` names are per-repo, so another repo's same-named branch is not this epic's.
    if (run?.base_branch === base && run.repo.toLowerCase() === plan.repo.toLowerCase()) keys.push(key);
  }
  return keys;
}

/** True when an epic member (or linked follow-up) run's PR (issue #1409) merged strictly after the epic's MERGED promotion PR —
 * i.e. `epic/*` carries work the default branch has not received. */
async function landedAfterPromotion(
  data: DataLayer,
  epicKey: string,
  promotionPr: string,
  statusByPrKey: Map<string, string>,
  mergedAtByPrKey: Map<string, string>,
): Promise<boolean> {
  if (statusByPrKey.get(promotionPr) !== "merged") return false;
  const promotedAt = mergedAtByPrKey.get(promotionPr);
  if (!promotedAt) return false;
  const promotedMs = Date.parse(promotedAt);
  for (const key of await epicLinkedRunKeys(data, epicKey)) {
    const run = await featureRunsTracking(data).get(key);
    const at = run?.pr_key ? mergedAtByPrKey.get(run.pr_key) : undefined;
    if (at && statusByPrKey.get(run?.pr_key ?? "") === "merged" && Date.parse(at) > promotedMs) return true;
  }
  return false;
}

/** Idempotent promotion pass (issue #299): open — and then track — the `epic/* → <default>`
 * promotion PR for every epic that has LANDED on a custom integration branch. This is the missing
 * counterpart to `ensureBaseBranch`: that creates the `epic/*` branch slices merge into; this
 * delivers the fully-landed branch to the default branch. Derives each epic's `delivery` signal at
 * read time (epic #412 — the `plans.delivery` column was retired) via the same pure `deriveDelivery`.
 *
 * Per promotable plan (`isPromotable`: `delivery = landed` AND base is `epic/*`):
 *   • No promotion PR yet → open ONE `epic/* → <default>` PR (idempotent against a remote head-branch
 *     lookup, so a crash between GitHub-create and the `promotion_pr` write can't duplicate it),
 *     record `promotion_pr`, mark `promotion_state = open`, and enroll it into the convergence + merge
 *     loop via `submitPr` (a real PR that must go green + converge before it merges — never an
 *     auto-merge). If the PR can't be opened this pass (no default branch resolvable, no transport),
 *     leave it at `promotion_state = ready` and retry next pass.
 *   • Promotion PR already recorded → project `promotion_state` from its live status
 *     (`merged → promoted`, else `open`); if its `pull_requests` row is absent (a prior `submitPr`
 *     failed / DB desync) re-enroll it (idempotent).
 *
 * A `main`-based epic (base is not `epic/*`) is never promotable — its slices already landed on the
 * default branch, so there is nothing to promote. Best-effort + per-plan isolated. */
export async function pollPromotion(data: DataLayer, engine: EngineClient, token: string) {
  // Preload every PR status once per pass (mirrors pollDelivery — avoids an N+1 `prs(data).get`).
  // Read the ADR-0065 derived edge (`derived_status`) so a terminated slice reads `abandoned`.
  const statusByPrKey = new Map<string, string>();
  const mergedAtByPrKey = new Map<string, string>();
  for (const pr of await prsTracking(data).all()) {
    statusByPrKey.set(pr.pr_key, pr.derived_status);
    if (pr.merged_at) mergedAtByPrKey.set(pr.pr_key, pr.merged_at);
  }
  for (const plan of await plans(data).all()) {
    const base = plan.base_branch;
    // A non-`epic/*` base is never promotable — short-circuit before the per-plan delivery join.
    if (!isEpicIntegrationBranch(base)) continue;
    try {
      // `plans.delivery` was retired (epic #412) — derive the landed signal at READ TIME from the
      // slice PRs (same pure `deriveDelivery` the `plan_delivery` VIEW encodes) instead of reading a
      // denormalised column, then apply the pure `isPromotable` predicate.
      const delivery = await derivePlanDelivery(data, plan, statusByPrKey);
      if (!isPromotable({ delivery, base_branch: base })) continue;
      // Already opened → project state from the promotion PR's live status, and re-enroll it if its
      // convergence row went missing (a prior submit failed, or the app/engine store desynced).
      // Issue #1409 review: a follow-up that JOINED the epic after its promotion PR already merged lands on
      // `epic/*` only — the persisted `promotion_pr` would otherwise block a second promotion forever. When a
      // member PR merged after the promotion PR did, release the recorded promotion and fall through to open
      // a fresh one (a still-open promotion PR needs nothing: its head is the branch, so it carries the work).
      if (plan.promotion_pr && (await landedAfterPromotion(data, plan.plan_key, plan.promotion_pr, statusByPrKey, mergedAtByPrKey))) {
        await plans(data).update(plan.plan_key, { promotion_pr: null, promotion_state: "ready", updated_at: now() });
        plan.promotion_pr = null;
        plan.promotion_state = "ready";
      }
      if (plan.promotion_pr) {
        const prStatus = statusByPrKey.get(plan.promotion_pr) ?? null;
        const nextState = derivePromotionState(true, prStatus === "merged");
        if (plan.promotion_state !== nextState) {
          await plans(data).update(plan.plan_key, { promotion_state: nextState, updated_at: now() });
        }
        if (prStatus === null) {
          const parsed = parsePr(plan.promotion_pr);
          // Thread the epic's escalation-steward opt-in (issue #889 review) so a re-enrolled
          // promotion PR inherits the parent epic's enrolment rather than dropping to the `false`
          // default (which would also overwrite a previously persisted opt-in with 0).
          if (parsed) await withRunStart([plan.plan_key], async () => submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, plan.auto_resolve_escalations === 1, undefined, null, null, null, null, false, true, null, await inheritedPriority(data, plan.plan_key)));
        }
        continue;
      }
      // Not opened yet: this epic is ready to promote. Resolve the target (default) branch; without
      // it we can't open the PR this pass, so surface `ready` and retry.
      const target = await fetchDefaultBranch(plan.repo, token);
      if (!target || target === base) {
        // `target === base` is a defensive guard (an `epic/*` base can't be the default), but never
        // open a branch-into-itself PR. Either way, mark ready and retry.
        if (plan.promotion_state !== "ready") {
          await plans(data).update(plan.plan_key, { promotion_state: "ready", updated_at: now() });
        }
        continue;
      }
      const tasks = await planTasks(data).find({ plan_key: plan.plan_key });
      const slicePrKeys = tasks.map((t) => t.pr_key).filter((k): k is string => !!k);
      const epicTitle = coalesceTitle(plan.title, plan.plan_key);
      const title = promotionPrTitle(base, target, epicTitle);
      const body = promotionPrBody(base, target, plan.plan_key, slicePrKeys);
      const result = await ensurePromotionPr(plan.repo, base, target, title, body, token);
      if (!result) {
        // No transport this pass — surface ready-to-promote and retry.
        if (plan.promotion_state !== "ready") {
          await plans(data).update(plan.plan_key, { promotion_state: "ready", updated_at: now() });
        }
        continue;
      }
      const promotionPrKey = `${plan.repo}#${result.number}`;
      // Persist the idempotency key + state BEFORE enrolling, so a submit failure can never lead a
      // later pass to open a second PR (it will see `promotion_pr` set and only re-enroll).
      await plans(data).update(plan.plan_key, {
        promotion_pr: promotionPrKey,
        promotion_state: "open",
        updated_at: now(),
      });
      const parsed = parsePr(promotionPrKey);
      // Thread the epic's escalation-steward opt-in (issue #889 review) so the freshly opened
      // promotion PR is enrolled with the parent epic's enrolment, not the `false` default.
      if (parsed) await withRunStart([plan.plan_key], async () => submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, plan.auto_resolve_escalations === 1, undefined, null, null, null, null, false, true, null, await inheritedPriority(data, plan.plan_key)));
      console.log(
        `[poller] promotion PR ${result.created ? "opened" : "reused"} ${promotionPrKey} (${base} -> ${target})`,
      );
    } catch (err) {
      console.error(`[poller] promotion ${plan.plan_key}: ${err}`);
    }
  }
}
