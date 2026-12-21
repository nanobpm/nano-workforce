// Issue #1812: a compiled delivery-graph `wait` node calls the shared `wait-probe` cell. A production
// broker has it deployed by convention (`resources/processes/`); a bare testkit engine that runs a
// compiled graph must deploy it first, exactly as shipped.
import { readFile } from "node:fs/promises";

export const WAIT_PROBE_BPMN_PATH = new URL("../resources/processes/wait-probe.bpmn", import.meta.url);

export async function deployWaitProbeCell(engine: {
  deployResources(resources: { name: string; content: string; contentType: string }[]): Promise<unknown>;
}): Promise<void> {
  const content = await readFile(WAIT_PROBE_BPMN_PATH, "utf8");
  await engine.deployResources([{ name: "wait-probe.bpmn", content, contentType: "application/xml" }]);
}
