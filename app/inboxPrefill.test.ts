// Inbox prefill (issue #915, nanobpm/nano-ide#603). Urban's Tasks inbox (and the pages `engineForm`
// drawer) now load the task's PROCESS-scope variables and prefill keyed form inputs from them, as
// Camunda Tasklist does. A user task's completion lands in process scope, so a value submitted in one
// round is still there when the same form reopens. Two invariants follow:
//
//  1. Every editable form output of a user task that can recur within one process instance is CLEARED
//     after it is consumed (or derived into an internal name and cleared on the task's own outputs), so
//     the next visit opens blank — a quick submit can never re-send stale guidance or a stale `approve`.
//     The behavioural repeat-visit tests live next to each model's harness
//     (`mergeLoopBehaviour.test.ts`, `mergeApproval.test.ts`, `escalationCellPrefill.test.ts`); this
//     file adds the CLASS guard over every committed model, plus the readonly-input positives.
//  2. Inputs that are MEANT to be shown (`prompt`, `question`, `prKey`) are kept.
import { after, test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { inboxContext, prefilledKeys } from "../test/inboxContext.ts";
import { runDeliveryGraph } from "./deliveryRunner.ts";
import { DELIVERY_HUMAN_ELEMENT, resolveDeliveryHumanTask } from "./deliveryHuman.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

const PROCESSES = "resources/processes";
const FORMS = "resources/forms";

/** Inputs a form is MEANT to prefill (readonly context), never cleared. */
const INTENDED_INPUTS = new Set(["prompt", "question", "prKey"]);

/** User tasks whose form outputs are deliberately NOT cleared in their own model, with the reason.
 *  Keyed `<process file>#<userTask id>`. Anything else must clear every editable form key. */
const EXEMPT: Record<string, string> = {
  // Called once per delivery-graph human node: a fresh instance per visit, which ends on completion.
  "delivery-human.bpmn#delivery-human-task": "single-shot called process",
  // A fresh called instance per escalation; its caller (implement-cell `escalate`) blanks the
  // propagated `resolution`/`answer` with `=null` call-activity inputs — asserted below.
  "human-escalation.bpmn#escalation": "cleared by the calling implement-cell",
  // Demo process: one decision, then the instance ends.
  "spine-demo.bpmn#decide": "single-shot demo",
};

type FormComponent = { key?: string; readonly?: boolean; components?: FormComponent[] };
function editableKeys(formId: string): string[] {
  const form = JSON.parse(readFileSync(`${FORMS}/${formId}.form`, "utf8")) as { components: FormComponent[] };
  const keys: string[] = [];
  const walk = (cs: FormComponent[]) => {
    for (const c of cs) {
      if (c.key && c.readonly !== true && !INTENDED_INPUTS.has(c.key)) keys.push(c.key);
      if (c.components) walk(c.components);
    }
  };
  walk(form.components);
  return keys;
}

/** Element blocks by id, and the control-flow graph, of one model. Besides sequence flows the graph
 *  carries the subprocess ENTRY (subProcess -> its start events) and COMPLETION (an end event of a
 *  subProcess -> that subProcess's outgoing flows) transitions, so a subprocess end is not mistaken
 *  for the end of the process instance: an outer loop can re-enter the subprocess with stale
 *  process-scoped input (#915 review). */
function graph(xml: string): { el: Map<string, string>; next: Map<string, string[]>; boundary: Map<string, string[]> } {
  const el = new Map<string, string>();
  for (const m of xml.matchAll(/<bpmn:(\w+) id="([^"]+)"[^>]*?(\/?)>/g)) {
    const start = m.index ?? 0;
    const close = m[3] === "/" ? start + m[0].length : xml.indexOf(`</bpmn:${m[1]}>`, start);
    // Stop at the first NESTED element so a subProcess never inherits its children's resets.
    const nested = xml.slice(start + m[0].length, close).search(/<bpmn:\w+ id="/);
    el.set(m[2], xml.slice(start, nested === -1 ? close : start + m[0].length + nested));
  }
  const next = new Map<string, string[]>();
  const link = (from: string, to: string) => next.set(from, [...(next.get(from) ?? []), to]);
  for (const m of xml.matchAll(/<bpmn:sequenceFlow id="[^"]+"[^>]*?sourceRef="([^"]+)"[^>]*?targetRef="([^"]+)"/g)) {
    link(m[1], m[2]);
  }
  // Direct children of each subProcess, tracked with a nesting stack (subprocesses nest).
  const stack: string[] = [];
  const startEvents: Array<[string, string]> = [];
  const endEvents: Array<[string, string]> = [];
  for (const m of xml.matchAll(/<(\/?)bpmn:(\w+)(?: id="([^"]+)")?[^>]*?(\/?)>/g)) {
    const [, closing, tag, id, selfClosing] = m;
    if (tag === "subProcess" && closing === "/") stack.pop();
    else if (closing === "" && id !== undefined) {
      const parent = stack.at(-1);
      if (parent !== undefined && tag === "startEvent") startEvents.push([parent, id]);
      if (parent !== undefined && tag === "endEvent") endEvents.push([parent, id]);
      if (tag === "subProcess" && selfClosing === "") stack.push(id);
    }
  }
  // Boundary events (#915 review): an activity can leave via an attached boundary event WITHOUT
  // completing, so its completion outputs (incl. any `=null` reset) never run on that path. Kept
  // apart from `next` so the traversal can follow them past a resetting activity.
  const boundary = new Map<string, string[]>();
  for (const m of xml.matchAll(/<bpmn:boundaryEvent id="([^"]+)"[^>]*?attachedToRef="([^"]+)"/g)) {
    boundary.set(m[2], [...(boundary.get(m[2]) ?? []), m[1]]);
  }
  const exits = new Map(endEvents.map(([sub]) => [sub, [...(next.get(sub) ?? [])]]));
  for (const [sub, id] of startEvents) link(sub, id);
  for (const [sub, id] of endEvents) for (const to of exits.get(sub) ?? []) link(id, to);
  return { el, next, boundary };
}

/** Only an `=null` OUTPUT resets the process-scope value the inbox prefills from. A task-local
 *  `=null` INPUT merely shadows it for that element and leaves the process variable intact (#915 review). */
const resets = (block: string, key: string) => block.includes(`<zeebe:output source="=null" target="${key}" />`);

/** Editable form keys of user task `taskId` NOT reset on every path leaving it: either on the task's
 *  OWN `=null` output, or by an element on EVERY downstream path before the token can revisit the
 *  task. Scoped per task (not a model-wide text search), so a SIBLING task resetting the same key
 *  cannot mask a missing reset (#915 review). */
function unresetKeys(xml: string, taskId: string, formId: string): string[] {
  const { el, next, boundary } = graph(xml);
  const task = el.get(taskId) ?? "";
  return editableKeys(formId).filter((key) => {
    if (task.includes(`<zeebe:output source="=null" target="${key}" />`)) return false;
    // DFS over every path from the task; a path is cleared when it hits a resetting element or ends.
    const seen = new Set<string>();
    const leaks = (id: string): boolean => {
      if (id === taskId) return true; // looped back without a reset
      if (seen.has(id)) return false;
      seen.add(id);
      // An interrupting boundary exit skips the activity's outputs, so it leaks even past a reset.
      if ((boundary.get(id) ?? []).some(leaks)) return true;
      if (resets(el.get(id) ?? "", key)) return false;
      return (next.get(id) ?? []).some(leaks);
    };
    return (next.get(taskId) ?? []).some(leaks) || (next.get(taskId) ?? []).length === 0;
  });
}

test("class guard is per-task: a sibling's reset of the same key does not mask a missing one (#915)", () => {
  const xml = readFileSync(`${PROCESSES}/plan-fanout.bpmn`, "utf8");
  const task = xml.match(/<bpmn:userTask id="plan-review-decision"[\s\S]*?<\/bpmn:userTask>/)?.[0] ?? "";
  const formId = task.match(/<zeebe:formDefinition formId="([^"]+)"/)?.[1] ?? "";
  assertEquals(unresetKeys(xml, "plan-review-decision", formId), [], "the committed task resets its own keys");
  const stripped = xml.replace(task, task.replace(/<zeebe:output source="=null" target="(directive|notes)" \/>/g, ""));
  assert(stripped.includes('<zeebe:output source="=null" target="directive" />'), "the sibling still resets directive");
  assertEquals(unresetKeys(stripped, "plan-review-decision", formId).sort(), ["directive", "notes"]);
});

test("class guard follows subprocess completion into outer loops: plan-fanout feature-escalation (#915)", () => {
  const xml = readFileSync(`${PROCESSES}/plan-fanout.bpmn`, "utf8");
  const task = xml.match(/<bpmn:userTask id="feature-escalation"[\s\S]*?<\/bpmn:userTask>/)?.[0] ?? "";
  assertEquals(unresetKeys(xml, "feature-escalation", "feature-escalation"), [], "the committed task resets its own keys");
  const stripped = xml.replace(task, task.replace('<zeebe:output source="=null" target="resolution" />', ""));
  assert(stripped !== xml, "the task's own resolution reset was removed");
  assertEquals(unresetKeys(stripped, "feature-escalation", "feature-escalation"), ["resolution"]);
});

test("class guard follows boundary-event exits that skip completion outputs: retro conformance-escalation (#915)", () => {
  const xml = readFileSync(`${PROCESSES}/retro.bpmn`, "utf8");
  const task = xml.match(/<bpmn:userTask id="conformance-escalation"[\s\S]*?<\/bpmn:userTask>/)?.[0] ?? "";
  const formId = task.match(/<zeebe:formDefinition formId="([^"]+)"/)?.[1] ?? "";
  assertEquals(unresetKeys(xml, "conformance-escalation", formId), [], "the committed model resets its keys");
  const ack = xml.match(/<bpmn:serviceTask id="record-conformance-ack"[\s\S]*?<\/bpmn:serviceTask>/)?.[0] ?? "";
  const stripped = xml.replace(ack, ack.replace('<zeebe:output source="=null" target="note" />', ""));
  assert(stripped !== xml, "record-conformance-ack's note reset was removed");
  // synthesize's SLA boundary routes back to conformance-escalation via record-synthesize-sla.
  assert(unresetKeys(stripped, "conformance-escalation", formId).includes("note"), "boundary path leaks a stale note");
});

test("class guard ignores task-local =null inputs: they shadow, not clear, the prefilled variable (#915)", () => {
  const xml = readFileSync(`${PROCESSES}/plan-fanout.bpmn`, "utf8");
  const call = xml.match(/<bpmn:userTask id="feature-escalation"[\s\S]*?<\/bpmn:userTask>/)?.[0] ?? "";
  const clear = '<zeebe:output source="=null" target="answer" />';
  assert(call.includes(clear), "the escalation derives answer into taskAnswer and clears the form key");
  assert(xml.includes('<zeebe:input source="=if (is defined(taskAnswer)) then taskAnswer else null" target="answer" />'), "the implement cell still receives the guidance");
  assertEquals(unresetKeys(xml, "feature-escalation", "feature-escalation"), []);
  // Without that output only the =null INPUTS on implement/trial-merge remain; they must not count.
  const stripped = xml.replace(call, call.replace(clear, ""));
  assert(stripped.includes('<zeebe:input source="=null" target="answer" />'), "local null inputs still present");
  assertEquals(unresetKeys(stripped, "feature-escalation", "feature-escalation"), ["answer"]);
});

test("class guard: every recurring user task's editable form outputs are cleared in its model (#915)", () => {
  const offenders: string[] = [];
  let checked = 0;
  for (const file of readdirSync(PROCESSES).filter((f) => f.endsWith(".bpmn"))) {
    const xml = readFileSync(`${PROCESSES}/${file}`, "utf8");
    for (const m of xml.matchAll(/<bpmn:userTask id="([^"]+)"[\s\S]*?<\/bpmn:userTask>/g)) {
      const [task, taskId] = m;
      const formId = task.match(/<zeebe:formDefinition formId="([^"]+)"/)?.[1];
      if (formId === undefined) continue;
      if (`${file}#${taskId}` in EXEMPT) continue;
      checked++;
      for (const key of unresetKeys(xml, taskId, formId)) {
        {
          offenders.push(`${file}#${taskId} (${formId}): "${key}" is never reset — it would prefill the next visit`);
        }
      }
    }
  }
  assert(checked > 10, `the guard actually inspected the models (checked ${checked})`);
  assertEquals(offenders, []);
});

test("the implement cell blanks the human-escalation form keys it propagates into the called instance (#915)", () => {
  const xml = readFileSync(`${PROCESSES}/implement-cell.bpmn`, "utf8");
  const escalate = xml.match(/<bpmn:callActivity id="escalate"[\s\S]*?<\/bpmn:callActivity>/)?.[0] ?? "";
  for (const key of editableKeys("feature-escalation")) {
    assert(escalate.includes(`<zeebe:input source="=null" target="${key}" />`), `implement-cell escalate must blank "${key}"`);
  }
});

test("the delivery-human prompt is a process variable of the task, so the inbox shows it (#915)", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    { name: "delivery-human.bpmn", content: readFileSync(`${PROCESSES}/delivery-human.bpmn`, "utf8"), contentType: "text/xml" },
  ]);
  const prompt = "Publish @acme/widget@1.2.3 to npm with your OTP, then click done.";
  const { processInstanceKey } = await engine.createInstance({
    processDefinitionId: "delivery-human",
    awaitCompletion: false,
    variables: { prompt, nodeId: "publish", escalationSlaTimeout: "PT1H" },
  });
  const [task] = (await engine.openUserTasks()).filter((t) => t.elementId === "delivery-human-task");
  assert(task !== undefined, "the human step is open");
  const pik = String(processInstanceKey);
  assertEquals((await inboxContext(engine, pik)).prompt, prompt, "the readonly 'Now do this' prompt is prefilled");
  assertEquals(await prefilledKeys(engine, pik, ["note", "value", "resolvedArtifact"]), [], "editable inputs open blank");
});

test("a compiled delivery-graph human prompt shows in the inbox, per task, for parallel human nodes (#1229)", async () => {
  // The compiled human node seeds `prompt` on its OWN subprocess (hoisting it to process scope would let
  // parallel human nodes overwrite each other). The inbox reads the task's scope chain
  // (nanobpm/nano-ide#704), so each open task shows its own prompt and never a sibling's.
  const engine = await createWasmEngineClient();
  engines.push(engine);
  const graph: DeliveryGraph = {
    name: "parallel humans",
    nodes: [
      { id: "ack", kind: "human", human: { prompt: "Confirm the changelog reads well." } },
      { id: "publish", kind: "human", human: { prompt: "Publish @acme/widget@1.2.3 with your OTP." } },
    ],
    edges: [],
  };
  // Issue #1916: each human node parks in its OWN shared `delivery-human` cell child, so deploy the cell.
  await engine.deployResources([
    { name: "delivery-human.bpmn", content: readFileSync(`${PROCESSES}/delivery-human.bpmn`, "utf8"), contentType: "text/xml" },
  ]);
  const run = await runDeliveryGraph(engine, graph, { escalationSlaTimeout: "PT1H", repoless: true });
  assert(run.ok, `runDeliveryGraph failed: ${JSON.stringify(run)}`);
  const pik = String(run.handle.processInstanceKey);
  await engine.drain();
  const open = (await engine.searchUserTasks({ state: "CREATED" })).filter((t) => t.elementId === DELIVERY_HUMAN_ELEMENT);
  assertEquals(open.length, 2, "both parallel human nodes are open");
  const seen: string[] = [];
  for (const t of open) {
    const taskKey = String(t.userTaskKey);
    const childKey = String(t.processInstanceKey);
    const ctx = await inboxContext(engine, childKey, taskKey);
    // The cell is seeded with its own graph `nodeId`, so the task's scope chain names the node it
    // belongs to — pair the shown prompt with THAT node's declared prompt.
    const node = graph.nodes.find((n) => n.id === ctx.nodeId);
    assert(node !== undefined, `task ${taskKey} carries its human node's id (got ${String(ctx.nodeId)})`);
    seen.push(node.id);
    assertEquals(ctx.prompt, node.human?.prompt, `${taskKey} shows its OWN prompt, never a sibling's`);
    assertEquals(await prefilledKeys(engine, childKey, ["note", "value", "resolvedArtifact"], taskKey), [], `${taskKey} editable inputs open blank`);
    // …and the ONE lookup routes it to that node under THIS graph instance.
    const res = await resolveDeliveryHumanTask(engine, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: childKey });
    assert(res?.ok === true && res.callerInstanceKey === pik && res.nodeId === node.id, `task ${taskKey} resolves to node ${node.id} of ${pik}: ${JSON.stringify(res)}`);
  }
  assertEquals(seen.sort(), graph.nodes.map((n) => n.id).sort(), "every human node has exactly one open task");
  assertEquals((await inboxContext(engine, pik)).prompt, undefined, "the prompt is not hoisted to process scope");
});

test("the delivery-human forms render the prompt readonly, so prefill shows it but never edits it (#915)", () => {
  for (const formId of ["delivery-human-ack", "delivery-human-publish"]) {
    const form = JSON.parse(readFileSync(`${FORMS}/${formId}.form`, "utf8")) as { components: FormComponent[] };
    const prompt = form.components.find((c) => c.key === "prompt");
    assert(prompt?.readonly === true, `${formId} keeps a readonly prompt`);
  }
});

test("a timer-boundary repeat visit reopens blank: retro synthesize SLA back to conformance-escalation (#1233)", async () => {
  // Behavioural counterpart of the boundary-exit class guard: the synthesize agent never completes,
  // its activation-anchored work-SLA boundary (issue #1161: the `pr.agent-sla-check` verdict, stubbed
  // here as expired) fires and routes back to conformance-escalation. The note
  // submitted on the FIRST visit must not prefill the reopened task.
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([
    { name: "retro.bpmn", content: readFileSync(`${PROCESSES}/retro.bpmn`, "utf8"), contentType: "text/xml" },
  ]);
  const acks: unknown[] = [];
  await engine.registerWorker("pr.retro-gather", () => ({}));
  await engine.registerWorker("senior:conformance", () => ({ status: "deviations" }));
  await engine.registerWorker("pr.conformance-record", () => ({ hasDeviations: true }));
  await engine.registerWorker("pr.conformance-ack", (job) => {
    acks.push((job as { variables: Record<string, unknown> }).variables.note);
    return {};
  });
  // `senior:retro` (synthesize) deliberately has no worker: its job stays open until the SLA fires.
  await engine.registerWorker("pr.agent-sla-check", (job) => ({
    agentSlaExpired: (job as { variables: Record<string, unknown> }).variables.jobType === "senior:retro",
    agentSlaReason: "",
  }));
  await engine.createInstance({
    processDefinitionId: "retro",
    awaitCompletion: false,
    variables: { planKey: "o/r#1", repo: "o/r", issueUrl: "", agentSlaTimeout: "PT1H" },
  });
  const openEscalation = async () => {
    const rows = (await engine.openUserTasks()).filter((t) => t.elementId === "conformance-escalation");
    assertEquals(rows.length, 1, "exactly one conformance-escalation task is open");
    return rows[0];
  };
  const first = await openEscalation();
  await engine.completeUserTask(first.userTaskKey, { note: "Accepted: the deviation is intentional." });
  assertEquals(acks[0], "Accepted: the deviation is intentional.", "the note still reaches the ack worker");
  await engine.advanceTime(5 * 60_000 + 1); // the first work-SLA check fires
  const second = await openEscalation();
  assert(second.userTaskKey !== first.userTaskKey, "the synthesize SLA boundary reopened the escalation");
  const pik = String(second.processInstanceKey);
  assertEquals(await prefilledKeys(engine, pik, editableKeys("conformance-escalation")), [], "no stale note prefilled");
});
