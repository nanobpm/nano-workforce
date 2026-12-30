// Issue #1812 / #1814: a compiled delivery-graph `wait` node calls the shared `wait-probe` cell and an
// `agent` node calls the shared `agent-work-sla` cell. A production broker has them deployed by
// convention (`resources/processes/`); a bare testkit engine that runs a compiled graph must deploy
// them first, exactly as shipped.
import { readFile } from "node:fs/promises";

export const WAIT_PROBE_BPMN_PATH = new URL("../resources/processes/wait-probe.bpmn", import.meta.url);
export const AGENT_WORK_SLA_BPMN_PATH = new URL("../resources/processes/agent-work-sla.bpmn", import.meta.url);
// Issue #1813: a converge/merge `agent` node enrolls its PR through the shared `converge-cell`.
export const CONVERGE_CELL_BPMN_PATH = new URL("../resources/processes/converge-cell.bpmn", import.meta.url);
// Issue #1815: a `connector` node dispatches (and hands off its lock) through the shared `delivery-connector` cell.
export const DELIVERY_CONNECTOR_BPMN_PATH = new URL("../resources/processes/delivery-connector.bpmn", import.meta.url);
// Issue #1916: a `human` node parks its task in the shared `delivery-human` cell.
export const DELIVERY_HUMAN_BPMN_PATH = new URL("../resources/processes/delivery-human.bpmn", import.meta.url);

// Issue #2052: a PR-opening `agent` node waits for a PR slot in the shared `pr-slot-gate`.
export const PR_SLOT_GATE_BPMN_PATH = new URL("../resources/processes/pr-slot-gate.bpmn", import.meta.url);

/** Deploys every shared cell a compiled delivery graph calls (`wait-probe` + `agent-work-sla` + `converge-cell` + `delivery-connector` + `delivery-human` + `pr-slot-gate`). */
export async function deployWaitProbeCell(engine: {
  deployResources(resources: { name: string; content: string; contentType: string }[]): Promise<unknown>;
}): Promise<void> {
  for (const [name, path] of [
    ["wait-probe.bpmn", WAIT_PROBE_BPMN_PATH],
    ["agent-work-sla.bpmn", AGENT_WORK_SLA_BPMN_PATH],
    ["converge-cell.bpmn", CONVERGE_CELL_BPMN_PATH],
    ["delivery-connector.bpmn", DELIVERY_CONNECTOR_BPMN_PATH],
    ["delivery-human.bpmn", DELIVERY_HUMAN_BPMN_PATH],
    ["pr-slot-gate.bpmn", PR_SLOT_GATE_BPMN_PATH],
  ] as const) {
    const content = await readFile(path, "utf8");
    await engine.deployResources([{ name, content, contentType: "application/xml" }]);
  }
}
