// Issue #890: an external agent's completion is an ALLOWLIST, by structure. The engine hoists every
// completion variable to process scope unless the task declares an explicit output mapping; then the whole
// completion (junk, engine-owned names, the reserved `io.nanobpm.*` keys) stays task-local and only the
// mapped targets leave. These rules hold for EVERY external-agent task, so there is no list of protected
// variables to maintain.
import { after, test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import "../test/completedElementInstances.ts";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { compileDeliveryGraph } from "./deliveryGraphCompiler.ts";
import { AGENT_RESULT_ATTEMPT_VAR, AGENT_RESULT_ENVELOPE, bridgeAgentResult } from "./supervisorPushBridge.ts";

const DIR = new URL("../resources/processes/", import.meta.url);
const unescape = (s: string): string =>
  s.replaceAll("&#34;", '"').replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&#60;", "<").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

type Mapping = { source: string; target: string };
const mappings = (kind: "input" | "output", body: string): Mapping[] =>
  // The delivery-graph compiler single-quotes an attribute whose value contains double quotes.
  [...body.matchAll(new RegExp(`<zeebe:${kind} source=(?:"([^"]*)"|'([^']*)') target="([^"]*)"`, "g"))].map((m) => ({
    source: unescape(m[1] ?? m[2] ?? "").replace(/^=/, ""),
    target: m[3] ?? "",
  }));

const processes = readdirSync(DIR).filter((f) => f.endsWith(".bpmn")).map((file) => ({ file, xml: readFileSync(new URL(file, DIR), "utf8") }));
const agentTasks = processes.flatMap(({ file, xml }) =>
  [...xml.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn:serviceTask>/g)]
    .filter((m) => (m[2] ?? "").includes('agentType="external"'))
    .map((m) => ({ at: `${file}#${m[1]}`, xml, inputs: mappings("input", m[2] ?? ""), outputs: mappings("output", m[2] ?? "") })),
);

/** The variables a process is seeded with: the fields of its start events' input shapes. */
function seededVariables(xml: string): Set<string> {
  const names = new Set<string>();
  for (const start of xml.matchAll(/<bpmn:startEvent\b[^>]*[^/]>([\s\S]*?)<\/bpmn:startEvent>/g)) {
    const shape = /name="io\.nanobpm\.dataEnvelope\.in" value="([^"]+)"/.exec(start[1] ?? "")?.[1];
    if (!shape) continue;
    const body = new RegExp(`<nano:shape id="${shape}"[^>]*>([\\s\\S]*?)</nano:shape>`).exec(xml)?.[1] ?? "";
    for (const f of body.matchAll(/<nano:\w+ name="([^"]+)"/g)) names.add(f[1] ?? "");
  }
  return names;
}
const reads = (source: string, name: string): boolean => new RegExp(`(?<![\\w.])${name}(?!\\w)`).test(source.replace(/"[^"]*"/g, '""'));
const isLiteral = (source: string): boolean => /^(null|true|false|-?\d+|"[^"]*")$/.test(source.trim());

/** The element an attempt-tag expression (`"<element>#" + string(<n>)`) names. */
const taggedElement = (source = ""): string | undefined => /^"([^"]+)#" \+ /.exec(source)?.[1];

test("every external-agent task declares explicit outputs, so its raw completion stays task-local", () => {
  assert(agentTasks.length >= 20, `found the agent tasks; saw ${agentTasks.length}`);
  assertEquals(agentTasks.filter((t) => t.outputs.length === 0).map((t) => t.at), []);
});

// The delivery-graph compiler is the other producer of agent tasks.
test("every COMPILED delivery-graph agent cell declares explicit outputs too", async () => {
  const r = await compileDeliveryGraph({
    nodes: [
      { id: "impl", kind: "agent", agent: { jobType: "senior:feature", prompt: "implement #1" }, emits: [{ name: "pr", type: "pr" }] },
      { id: "review", kind: "agent", agent: { jobType: "senior:pr-review" } },
    ],
    edges: [{ from: "impl", to: "review" }],
  });
  assert(r.ok, `expected the graph to compile, got ${JSON.stringify(r)}`);
  const cells = [...r.bpmn.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn:serviceTask>/g)].map((m) => ({ id: m[1] ?? "", body: m[2] ?? "" })).filter((c) => c.body.includes('agentType="external"'));
  assertEquals(cells.length, 2);
  for (const { id, body } of cells) {
    assertEquals(taggedElement(mappings("input", body).find((i) => i.target === "pushEvidenceAttempt")?.source), id, "the tag names the task's own element");
    const targets = mappings("output", body).map((o) => o.target);
    assert(targets.includes("status"), `the cell maps its result out: ${targets.join(", ")}`);
    assertEquals(targets.filter((x) => x.startsWith("io.nanobpm")), []);
  }
});

test("no agent task maps out a reserved io.nanobpm.* key or a guard* snapshot", () => {
  const bad = agentTasks.flatMap((t) =>
    [...t.inputs, ...t.outputs].filter((o) => o.target.startsWith("io.nanobpm") || /^guard[A-Z]/.test(o.target)).map((o) => `${t.at}: ${o.target}`),
  );
  assertEquals(bad, []);
});

// Inside an output expression a name resolves to the AGENT's value first, so an output that reads an
// engine-owned variable (a counter increment, a join) launders a forged one into process scope.
test("no agent-task output writes from, or reads, a variable the engine owns", () => {
  const bad: string[] = [];
  let seededProcesses = 0;
  for (const t of agentTasks) {
    const seeded = seededVariables(t.xml);
    if (seeded.size > 0) seededProcesses++;
    const settled = [...t.xml.matchAll(/<bpmn:intermediateThrowEvent id="[^"]+-settle"[\s\S]*?<\/bpmn:intermediateThrowEvent>/g)].flatMap((m) => mappings("output", m[0]).map((o) => o.target));
    for (const o of t.outputs) {
      if (isLiteral(o.source)) continue;
      for (const v of new Set([...seeded, ...settled])) {
        if (o.target === v || reads(o.source, v)) bad.push(`${t.at}: ${o.target} <- ${v}`);
      }
    }
  }
  assert(seededProcesses > 0, "start shapes were read");
  assertEquals(bad, []);
});

test("each settle step names the attempt its agent task was tagged with", () => {
  let checked = 0;
  for (const { file, xml } of processes) {
    for (const m of xml.matchAll(/<bpmn:intermediateThrowEvent id="([^"]+)-settle"[\s\S]*?<\/bpmn:intermediateThrowEvent>/g)) {
      const agent = agentTasks.find((t) => t.at === `${file}#${m[1]}`);
      const tag = agent?.inputs.find((i) => i.target === "pushEvidenceAttempt")?.source;
      assert(tag, `${file}#${m[1]} is tagged`);
      assertEquals(mappings("output", m[0]).find((o) => o.target === AGENT_RESULT_ATTEMPT_VAR)?.source, tag, `${file}#${m[1]}`);
      checked++;
    }
  }
  assertEquals(checked, 7);
});

// An interrupted agent never reaches its settle step. The SLA path must still advance the sequence (or the
// retry reuses the tag and its evidence becomes ambiguous) and drop the previous agent's tag.
test("each SLA path past a tagged agent advances the attempt and clears the stale tag", () => {
  for (const [file, id] of [["merge-loop.bpmn", "end_ci_sla"], ["merge-loop.bpmn", "end_reb_sla"], ["implement-cell.bpmn", "record-escalation-sla"]]) {
    const xml = processes.find((p) => p.file === file)?.xml ?? "";
    const outs = mappings("output", new RegExp(`<bpmn:\\w+ id="${id}"[\\s\\S]*?</bpmn:extensionElements>`).exec(xml)?.[0] ?? "");
    assertEquals(outs.find((o) => o.target === AGENT_RESULT_ATTEMPT_VAR)?.source, "null", id);
    assert(outs.some((o) => o.target === "agentAttemptSeq" && o.source.endsWith("+ 1")), id);
  }
});

// A literal tag is reused when a loop re-enters the agent (the retro synthesis retry after an SLA timeout),
// and two scopes with one tag yield no evidence at all.
test("every attempt tag follows the engine-owned sequence, and every consumer names a real agent's tag", () => {
  const tagged = agentTasks.flatMap((t) => t.inputs.filter((i) => i.target === "pushEvidenceAttempt").map((i) => ({ at: t.at, source: i.source })));
  assertEquals(tagged.length, 10);
  // The bridge matches the tag's element against the run's owning element; a mismatch is never evidence.
  assertEquals(tagged.filter((t) => taggedElement(t.source) !== t.at.split("#")[1]).map((t) => t.at), []);
  // A bridge trusts a marker only outside every agent's own scope, and it knows those scopes by their tag.
  const bridgedProcesses = new Set(tagged.map((t) => t.at.split("#")[0]));
  assertEquals(agentTasks.filter((t) => bridgedProcesses.has(t.at.split("#")[0]) && !tagged.some((x) => x.at === t.at)).map((t) => t.at), []);
  assertEquals(tagged.filter((t) => !reads(t.source, "agentAttemptSeq")).map((t) => t.at), []);
  let consumers = 0;
  for (const { file, xml } of processes) {
    for (const c of mappings("input", xml).filter((i) => i.target === AGENT_RESULT_ATTEMPT_VAR)) {
      assert(tagged.some((t) => t.at.startsWith(`${file}#`) && t.source === c.source), `${file}: ${c.source}`);
      consumers++;
    }
  }
  assertEquals(consumers, 3);
});

// The envelope never reaches process scope, so a worker reading it without a bridge silently sees nothing.
test("every worker that reads the agent-result envelope bridges it", () => {
  const dir = new URL("../workers/", import.meta.url);
  const readers = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => ({ f, code: readFileSync(new URL(f, dir), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "") }))
    .filter(({ code }) => /["'`]io\.nanobpm\.agentResult["'`]|\b(AGENT_RESULT_ENVELOPE|supervisorPush|runAuthoredHead)\b/.test(code));
  assert(readers.length >= 7, `found the envelope readers; saw ${readers.length}`);
  assertEquals(readers.filter(({ code }) => !/\b(withAgentResult|bridgedSupervisorPushed)\(/.test(code)).map(({ f }) => f), []);
});

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

test("engine: a review round's undeclared keys never reach process scope, and its envelope is bridged by attempt", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "c.bpmn", content: readFileSync(new URL("convergence-loop.bpmn", DIR), "utf8"), contentType: "text/xml" }]);
  const envelope = { pushed: true, headSha: "c0ffee", commits: ["c0ffee"] };
  const results: Record<string, Record<string, unknown>> = {
    "lock.acquire": { lockGranted: true },
    "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
    "pr.capture-head": { roundEntryHead: "sha-entry" },
    "pr.liveness-check": { prGone: "" },
    "senior:pr-review": {
      status: "addressed", summary: "fixed", neverDeclared: "junk", humanApproval: false, agentAttemptSeq: 41,
      [AGENT_RESULT_ATTEMPT_VAR]: "forged#1", [AGENT_RESULT_ENVELOPE]: envelope,
    },
  };
  let seen: Record<string, unknown> | undefined;
  for (const [type, result] of Object.entries(results)) await engine.registerWorker(type, () => result);
  await engine.registerWorker("pr.persist-round", (job) => {
    seen = job.variables as Record<string, unknown>;
    return {};
  });
  const { processInstanceKey } = await engine.createInstance({
    processDefinitionId: "convergence-loop",
    awaitCompletion: false,
    variables: {
      prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "https://example.test/pr/1", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M",
      ackRetryRound: 0, ackRetryMax: 2, abandonUrl: "", abandonBrief: "", huskRetries: 0, progressed: true, advMax: 0, humanApproval: true,
    },
  });
  assert(seen, "persist-round ran");
  assert(!("neverDeclared" in seen), "an undeclared key is dropped");
  assert(!(AGENT_RESULT_ENVELOPE in seen), "the reserved envelope stays task-local");
  assertEquals([seen.status, seen.humanApproval, seen.agentAttemptSeq, seen[AGENT_RESULT_ATTEMPT_VAR]], ["addressed", true, 1, "review-round#0"]);
  const bridged = await bridgeAgentResult(engine, processInstanceKey, seen);
  assertEquals(bridged[AGENT_RESULT_ENVELOPE], envelope);
});

test("engine: a retro synthesis retried after an SLA timeout still hands its envelope to promote-pr and record", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "r.bpmn", content: readFileSync(new URL("retro.bpmn", DIR), "utf8"), contentType: "text/xml" }]);
  const audit = { branch: "conformance-branch" };
  const envelope = { branch: "retro/o-r-1", transcript: "retry" };
  const seen: Record<string, Record<string, unknown>> = {};
  const cleared = { status: null, pr: null, branch: null };
  await engine.registerWorker("pr.retro-gather", () => ({ conformanceDigest: "", retroDigest: "", retroLearnings: 1 }));
  await engine.registerWorker("senior:conformance", () => ({ status: "met", hasDeviations: false, [AGENT_RESULT_ENVELOPE]: audit }));
  // Bridged where the workers bridge it: while the job runs, before a later agent can start.
  const record = async (job: { elementId?: string; processInstanceKey?: string; variables: Record<string, unknown> }) => {
    seen[String(job.elementId)] = await bridgeAgentResult(engine, job.processInstanceKey, job.variables, 0);
  };
  await engine.registerWorker("pr.conformance-record", async (job) => {
    await record(job);
    return cleared;
  });
  await engine.registerWorker("pr.conformance-ack", () => cleared);
  await engine.registerWorker("pr.agent-sla-check", () => ({ agentSlaExpired: true }));
  for (const type of ["pr.retro-promote-pr", "pr.retro-record"]) {
    await engine.registerWorker(type, async (job) => {
      await record(job);
      return {};
    });
  }
  const { processInstanceKey } = await engine.createInstance({
    processDefinitionId: "retro",
    awaitCompletion: false,
    variables: { planKey: "o/r#1", repo: "o/r", issueUrl: "https://example.test/issues/1", agentSlaTimeout: "PT2H" },
  });
  // No synthesis worker yet: the first run hangs until the SLA check interrupts it.
  await engine.advanceTime(5 * 60_000 + 1);
  assert(seen["record-synthesize-sla"], "the first synthesis timed out");
  await engine.registerWorker("senior:retro", () => ({ status: "filed", [AGENT_RESULT_ENVELOPE]: envelope }));
  const [task] = await engine.searchUserTasks({ processInstanceKey });
  assert(task, "the timeout parked on the human review");
  await engine.completeUserTask(task.userTaskKey, {});
  const bridged = (id: string): unknown => {
    assert(seen[id], `${id} ran`);
    return seen[id][AGENT_RESULT_ENVELOPE];
  };
  assertEquals(bridged("record-conformance"), audit);
  assertEquals(bridged("promote-pr"), envelope);
  assertEquals(bridged("record"), envelope);
});
