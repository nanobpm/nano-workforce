// Makes the testkit's WASM engine answer `getElementInstance` for a FINISHED element, like the gateway.
//
// The released gateway serves `GET /element-instances/{key}` for completed and terminated elements. The
// testkit derives its answer from the snapshot, which keeps only ACTIVE ones, so there a settled agent
// task has no owner. The agent-result bridge (app/supervisorPushBridge.ts) rejects a run with no known
// owner (issue #890), so without this no envelope would ever be bridged in an engine test. The owner comes
// from the engine's own event log, so an element the engine never activated still answers `null`.
//
// Importing this module installs it. Any test that runs the bridge on a WASM engine needs it;
// `#test-boot` and `test/lockWorld.ts` already import it.
import { TestEngine } from "@nanobpm/engine-wasm/readmodel";
import { WasmEngineClient } from "@nanobpm/urban-testkit";

const clientProto = WasmEngineClient.prototype;
const engineProto = TestEngine.prototype;
const activeOnly = clientProto.getElementInstance;
const snapshot = engineProto.snapshot;

// The client keeps its raw engine private, but its synchronous `snapshot()` calls the raw one on it.
let lastSnapshotOf: TestEngine | undefined;
engineProto.snapshot = function (this: TestEngine) {
  lastSnapshotOf = this;
  return snapshot.call(this);
};

function rawEngine(client: WasmEngineClient): TestEngine {
  lastSnapshotOf = undefined;
  client.snapshot();
  const raw = lastSnapshotOf;
  lastSnapshotOf = undefined;
  if (raw === undefined) throw new Error("test/completedElementInstances.ts: WasmEngineClient.snapshot() no longer reads TestEngine — revisit this double");
  return raw;
}

clientProto.getElementInstance = async function (this: WasmEngineClient, elementInstanceKey: string) {
  const active = await activeOnly.call(this, elementInstanceKey);
  if (active !== null) return active;
  const events: { type: string; element_instance_key?: unknown; instance_key?: unknown; element_id?: unknown }[] = JSON.parse(rawEngine(this).events());
  const ev = events.find((e) => e.type === "ElementActivating" && String(e.element_instance_key) === elementInstanceKey.trim());
  if (ev === undefined) return null;
  if (typeof ev.element_id !== "string") throw new Error("test/completedElementInstances.ts: ElementActivating has no element_id — revisit this double");
  return { elementInstanceKey: elementInstanceKey.trim(), processInstanceKey: String(ev.instance_key), elementId: ev.element_id, state: "COMPLETED" };
};
