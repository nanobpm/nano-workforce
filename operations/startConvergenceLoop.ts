// POST /app/api/actions/start/convergence-loop → operationId `startConvergenceLoop` (ADR 0058/0059,
// base /app/api). The ONE door for starting a convergence loop — the page's "Start review" form, an
// external webhook relay, a CI job, and Swagger all POST here. Parse the PR reference and
// register/refresh the PR aggregate (idempotent on prKey) before starting the loop.
//
// The request body is FLAT (`{ pr | url, dependsOn?, maxRounds?, autoMerge?, convergeOnly? }`), not
// wrapped in a `variables` envelope: this is a purpose-built operation, not a generic engine "start
// process" call, so it does not leak the engine's variable-map concept to callers. `autoMerge` is
// the positive, preferred form for UI/API callers; `convergeOnly` remains a legacy negative alias.
// When both are present, `autoMerge` wins. The body is a `oneOf` — EXACTLY ONE of `pr` or `url` — so
// the runtime rejects an empty or ambiguous target at the edge (a 400 that names the allowed
// shapes); this delegate no longer coalesces `pr ?? url`, it just narrows the validated variant. It
// keeps the PR-parse guard because the reference FORMAT (owner/repo#123 or a URL) is app logic the
// JSON schema can't express — an unparseable reference is a 400.

import { InvalidAgentSlaOverrideError, type ResolvedAgentSla, resolveRunAgentSla } from "../app/agentSla.ts";
import { withProcessInstanceKey } from "../app/apiShape.ts";
import { admitWithAutoAcceptPolicyHeld, autoAcceptPolicyLockKey, parseAutoAcceptAfterRounds, withKeyLock } from "../app/autoAccept.ts";
import { explicitAutoResolveEscalations } from "../app/autoResolveEscalations.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { type AdoptionRequest, adoptedEffectiveSettings, customInstructionsWarnings, maxRoundsClampWarnings, reconcileAdoption } from "../app/effectiveSettings.ts";
import { clearFollowUpPolicy, parseFollowUpPolicy, setFollowUpPolicy } from "../app/followUps.ts";
import { fetchIssueLabels } from "../app/github.ts";
import { admitSubmitter, withDeclaredAgent } from "../app/identity.ts";
import { once, parsePriority, resolvePriority } from "../app/priority.ts";
import { parsePr } from "../app/prParse.ts";
import { submitPr } from "../app/prSubmit.ts";
import { asSubmission } from "../app/restoreSwitch.ts";
import { clampRounds } from "../app/rounds.ts";
import { getRunAgentSla } from "../app/runAgentSla.ts";
import { MAX_ROUNDS } from "../app/serviceConfig.ts";
import { timeStep, withSubmitTimer } from "../app/submitTimings.ts";
import { assertAdoptableHead, defaultAdoptHeadReader } from "../app/unmanagedPrPass.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("startConvergenceLoop", async (input, app) =>
  // Per-step submit timings (issue #1858): total + each step, warning above ~2 s.
  withSubmitTimer("start-convergence", () => startConvergence(input, app), {
    info: (m) => app.log.info(m),
    warn: (m) => app.log.warn(m),
  }));

type Handler = Parameters<typeof defineOperation<"startConvergenceLoop">>[1];

async function startConvergence(...[{ body, caller, req }, app]: Parameters<Handler>): Promise<Awaited<ReturnType<Handler>>> {
  // The runtime validates a well-formed body against openapi.yaml, but a directly-invoked delegate
  // (or a missing body) leaves `body` undefined — guard so that becomes a 400, not a 500 from `in`.
  if (!body || typeof body !== "object") {
    app.log.warn("start-convergence rejected: missing request body");
    return { status: 400, body: { error: "request body is required (owner/repo#123 or a PR URL)" } };
  }
  const raw = ("pr" in body ? body.pr : body.url).trim();
  const parsed = parsePr(raw);
  if (!parsed) {
    app.log.warn("start-convergence rejected: unparseable PR reference", { raw });
    return { status: 400, body: { error: "could not parse PR (use owner/repo#123 or a PR URL)" } };
  }
  // Issue #1189: the caller must have write access to the repo on GitHub (auth off → unchanged).
  const access = await admitSubmitter(caller, parsed.repo);
  if (!access.ok) {
    app.log.warn("start-convergence rejected: repo access", { prKey: parsed.prKey, status: access.status });
    return { status: access.status, body: access.body };
  }
  // Fork preflight (issues #969, #1441): a cross-repo (fork) PR is converged by cloning (and pushing
  // to) the fork, which needs the author to allow maintainer edits. A fork without that permission, or
  // whose repository is gone, is refused here with a clear 400 — the same rule Adopt applies
  // (`assertAdoptableHead`). An unreadable head (transport down) fails open to the loop, whose
  // `capture-head` task applies the same check.
  try {
    await timeStep("fork-preflight", () => assertAdoptableHead(parsed.repo, parsed.number, (repo, number) =>
      defaultAdoptHeadReader(repo, number).catch(() => null), "converged"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    app.log.warn("start-convergence rejected: cross-repo (fork) PR the loop cannot push to", { prKey: parsed.prKey, message });
    return { status: 400, body: { error: message } };
  }
  const dependsOn = body.dependsOn ?? [];
  const maxRounds = clampRounds(body.maxRounds, MAX_ROUNDS);
  // Prefer the positive autoMerge form so an unchecked UI box is explicitly review-only. Legacy
  // callers that omit autoMerge retain the existing convergeOnly/global-default behavior. A
  // PRESENT-but-non-boolean `autoMerge` (e.g. the string "true") is a 400 (issue #916): it used to
  // read as silently false (`=== true`), so a mistyped merge request ran review-only with no signal.
  if ("autoMerge" in body && typeof body.autoMerge !== "boolean") {
    app.log.warn("start-convergence rejected: autoMerge must be a boolean", { autoMerge: body.autoMerge });
    return { status: 400, body: { error: "autoMerge must be a boolean (true or false)" } };
  }
  const hasAutoMerge = typeof body.autoMerge === "boolean";
  const autoMerge = hasAutoMerge ? body.autoMerge : body.convergeOnly === true ? false : undefined;
  // Opt-in escalation steward (issue #889): only when explicitly requested do this loop's
  // escalations become eligible for steward auto-resolution. Default off.
  // Absent ⇒ the project default NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT (issue #1357); explicit false opts out.
  const autoResolveEscalations = explicitAutoResolveEscalations(body);
  // Optional operator steering (issue #956), mirrored from the feature door: a present-but-non-string
  // `customInstructions` is a 400 (the same way `autoMerge` is validated, #916) — silently dropping it
  // would leave the operator believing they steered the loop when nothing was appended. Blank is
  // normalized to null downstream (submitPr) so the prompt stays byte-identical to no-instructions.
  if ("customInstructions" in body && typeof body.customInstructions !== "string") {
    app.log.warn("start-convergence rejected: customInstructions must be a string", { customInstructions: body.customInstructions });
    return { status: 400, body: { error: "customInstructions must be a string" } };
  }
  const customInstructions = "customInstructions" in body && typeof body.customInstructions === "string"
    ? body.customInstructions
    : null;
  // Opt-in auto-accept of residual "Needs a closer look" findings after N rounds (issue #1133). A
  // present-but-invalid value is a 400; 0 = explicitly off (overrides a repo default).
  const autoAccept = parseAutoAcceptAfterRounds(Reflect.get(body, "autoAcceptAfterRounds"));
  // Per-run merged-PR follow-up policy (issue #1259): task | dispatch | off; omitted = repo default.
  const rawFollowUps = Reflect.get(body, "followUps");
  const followUps = parseFollowUpPolicy(rawFollowUps);
  if (rawFollowUps !== undefined && rawFollowUps !== null && followUps === undefined) {
    app.log.warn("start-convergence rejected: invalid followUps");
    return { status: 400, body: { error: "followUps must be one of task, dispatch, off" } };
  }
  if ("error" in autoAccept) {
    app.log.warn("start-convergence rejected: invalid autoAcceptAfterRounds", { message: autoAccept.error });
    return { status: 400, body: { error: autoAccept.error } };
  }
  // Issue #2053: anything but an integer level would raise an engine incident, so it is refused here.
  const priority = parsePriority(Reflect.get(body, "priority"));
  if (!priority.ok) {
    app.log.warn("start-convergence rejected: invalid priority");
    return { status: 400, body: { error: priority.error } };
  }
  // Per-run agent SLA (issue #1160): explicit > the PR's size label > (inherited/global default, in
  // submitPr). An invalid / over-cap explicit value is a 400 at the edge.
  let agentSla: ResolvedAgentSla | null;
  const readLabels = once(() => fetchIssueLabels(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? ""));
  try {
    agentSla = await resolveRunAgentSla(Reflect.get(body, "agentSlaTimeout"), readLabels);
  } catch (err) {
    if (err instanceof InvalidAgentSlaOverrideError) {
      app.log.warn("start-convergence rejected: invalid agentSlaTimeout", { message: err.message });
      return { status: 400, body: { error: err.message } };
    }
    throw err;
  }
  const runPriority = resolvePriority(priority.priority, priority.priority === undefined ? await readLabels() : null);
  // Policy init/cleanup is serialized with admission per PR (issue #1133 review): otherwise an
  // omitted-field request's post-admission clear could erase a concurrent request's explicit opt-out.
  // ONE policy resolver for every entry point (issue #1139): crash-safe init, cleared for a new loop,
  // kept for an adopted live loop.
  let autoAcceptBefore: number | null = null;
  const result = await withKeyLock(autoAcceptPolicyLockKey(parsed.prKey), async () => {
    const admitted = await admitWithAutoAcceptPolicyHeld(
      app.data,
      parsed.prKey,
      autoAccept.value,
      () => asSubmission(parsed.prKey, () => submitPr(app.data, app.engine, parsed, dependsOn, maxRounds, false, null, false, autoResolveEscalations, autoMerge, null, null, customInstructions, agentSla, true, true, withDeclaredAgent(access.ownership, declaredAgentOf(req, app.log)), runPriority)),
      (r) => !("alreadyRunning" in r && r.alreadyRunning === true),
    );
    autoAcceptBefore = admitted.before;
    const r = admitted.result;
    // Follow-up override: written only after SUCCESSFUL admission (a throwing submitPr must not leave
    // a failed request's policy active), inside serialized admission (issue #1259 review).
    if (followUps !== undefined) setFollowUpPolicy(app.data, parsed.prKey, followUps);
    if (followUps === undefined && !("alreadyRunning" in r && r.alreadyRunning === true)) await clearFollowUpPolicy(app.data, parsed.prKey);
    // Attribution is recorded once, under submitPr's enrollment locks (app/prSubmit.ts) — a second
    // write here, after those locks release, could restore a key a merge handoff already rebound.
    return r;
  });
  app.log.info("convergence loop started", {
    prKey: parsed.prKey,
    alreadyRunning: "alreadyRunning" in result && result.alreadyRunning === true,
    dependsOn: dependsOn.length,
    maxRounds,
    autoMerge: autoMerge ?? body.convergeOnly !== true,
    autoResolveEscalations,
    hasCustomInstructions: customInstructions != null && customInstructions.trim() !== "",
  });
  const adopted = "alreadyRunning" in result && result.alreadyRunning === true;
  if (adopted) {
    // Issue #1125: an idempotent repeat submit is 200 OK with the LIVE run and a structured report
    // of what took effect — read back from the row projection `/status` and finalize use.
    const adoption = "adoption" in result ? result.adoption : undefined;
    const processInstanceKey = "processKey" in result && typeof result.processKey === "string" ? result.processKey : null;
    if (!adoption) {
      return { status: 200, body: { outcome: "adopted", prKey: parsed.prKey, alreadyRunning: true, processInstanceKey, warnings: [] } };
    }
    const req: AdoptionRequest = {};
    // The merge intent the caller asked for: `autoMerge` wins, else an explicit `convergeOnly` (either
    // value) is its alias — so `convergeOnly:false` is reconciled too, not silently dropped.
    if (autoMerge !== undefined) req.autoMerge = autoMerge;
    else if (typeof body.convergeOnly === "boolean") req.autoMerge = !body.convergeOnly;
    const adoptWarnings: string[] = [];
    if (hasAutoMerge && typeof body.convergeOnly === "boolean") {
      adoptWarnings.push("convergeOnly was ignored because autoMerge was also supplied (autoMerge wins)");
    }
    if ("autoResolveEscalations" in body && typeof body.autoResolveEscalations === "boolean") req.autoResolveEscalations = body.autoResolveEscalations;
    // A project-default opt-in (issue #1357) can switch the steward on without the request naming it.
    if (!("autoResolveEscalations" in body) && "autoResolveEscalationsAdopted" in result && result.autoResolveEscalationsAdopted === true) {
      adoptWarnings.push("autoResolveEscalations was enabled on the live run by the project default (NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT)");
    }
    if (typeof body.maxRounds === "number") {
      req.maxRounds = maxRounds;
      if (body.maxRounds !== maxRounds) req.maxRoundsRequested = body.maxRounds;
    }
    adoptWarnings.push(...maxRoundsClampWarnings(body.maxRounds, maxRounds));
    if (customInstructions != null) req.customInstructions = customInstructions;
    if (body.dependsOn !== undefined) req.dependsOn = dependsOn;
    if (autoAccept.value !== undefined) req.autoAcceptAfterRounds = { from: autoAcceptBefore, to: autoAccept.value };
    if (priority.priority !== undefined) adoptWarnings.push("priority was ignored because the run is already going; change it with `nwf priority set`");
    const slaRequested = Reflect.get(body, "agentSlaTimeout");
    if (typeof slaRequested === "string" && slaRequested.trim() !== "") req.agentSlaTimeout = slaRequested;
    return {
      status: 200,
      body: {
        outcome: "adopted",
        prKey: parsed.prKey,
        alreadyRunning: true,
        processInstanceKey,
        effective: adoptedEffectiveSettings(adoption.after, await getRunAgentSla(app.data, parsed.prKey)),
        reconciled: reconcileAdoption(req, adoption),
        warnings: adoptWarnings,
      },
    };
  }
  const warnings: string[] = [];
  warnings.push(...maxRoundsClampWarnings(body.maxRounds, maxRounds));
  if (hasAutoMerge && typeof body.convergeOnly === "boolean") {
    warnings.push("convergeOnly was ignored because autoMerge was also supplied (autoMerge wins)");
  }
  warnings.push(...customInstructionsWarnings(body.customInstructions));
  return { status: 201, body: { ...withProcessInstanceKey(result), outcome: "started", warnings } };
}
