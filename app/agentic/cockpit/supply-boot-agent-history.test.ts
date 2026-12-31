// Unit tests for the SUPPLY cockpit boot layer's engine-native AGENT-HISTORY panel (issue #745/#747).
//
// The testable heart of the consumer half: the cockpit renders a settled agent-history list (sourced
// from engine searchAgentInstances) beside the live supply list; selecting a
// run renders its ordered conversation turns + metrics (sourced from engine searchAgentInstanceHistory)
// keyed by agentInstanceKey — never a relay stream id. No browser, no engine, no socket.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeDocument, FakeElement, FakeSocket } from "../../../test/agentic-cockpit-doubles.ts";
import type {
  AgentHistory as AgentHistoryReport,
  AgentInstanceList as AgentInstanceListReport,
} from "../../../nano-generated/api-io.d.ts";
import { bootSupplyCockpit, type SupplyCockpitEnv } from "./supply-boot.ts";
import type { SupplyReport } from "./supply-view.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const worker = { instance: "wk-a", identity: "leaf-1", stream: "wk-a", family: "senior", host: "h1", jobKeys: [], live: true, staleMs: 0 };
const supply: SupplyReport = { count: 1, workers: [worker], leaves: [{ token: "senior", workers: [worker] }] };

const instances: AgentInstanceListReport = {
  page: { totalItems: 2 },
  items: [
    { agentInstanceKey: "ai-old", status: "COMPLETED", processInstanceKey: "pi-1", elementId: "implement-task", completionDate: "2024-01-01T00:00:00Z", metrics: { inputTokens: 100, outputTokens: 20, modelCalls: 2, toolCalls: 1 } },
    { agentInstanceKey: "ai-new", status: "IDLE", processInstanceKey: "pi-2", lastUpdatedDate: "2024-02-01T00:00:00Z" },
  ],
};

const history: AgentHistoryReport = {
  agentInstanceKey: "ai-old",
  page: { totalItems: 1 },
  instance: instances.items[0],
  items: [
    { historyItemKey: "h-0", agentInstanceKey: "ai-old", loopIteration: 0, role: "ASSISTANT", commitStatus: "COMMITTED", content: [{ contentType: "TEXT", text: "did the thing" }], toolCalls: [] },
  ],
};

interface Rig {
  readonly env: SupplyCockpitEnv;
  readonly host: FakeElement;
  requestedHistoryKey: string | undefined;
  errors: unknown[];
}

function rig(withAgentHistory = true): Rig {
  const host = new FakeElement("body");
  const state: Rig = {
    host,
    requestedHistoryKey: undefined,
    errors: [],
    env: {
      host,
      doc: new FakeDocument(),
      fetchSupply: () => Promise.resolve(supply),
      ...(withAgentHistory
        ? {
            fetchAgentInstances: () => Promise.resolve(instances),
            fetchAgentHistory: (agentInstanceKey: string) => {
              state.requestedHistoryKey = agentInstanceKey;
              return Promise.resolve(history);
            },
          }
        : {}),
      connectRelay: () => new FakeSocket(),
      createTerminal: (terminalHost) => {
        terminalHost.appendChild(new FakeElement("pre"));
        return { write: () => {}, dispose: () => {} };
      },
      setTimer: () => 0,
      clearTimer: () => {},
      onError: (err) => state.errors.push(err),
    },
  };
  return state;
}

test("refresh renders the engine agent-history list, sorted newest-first", async () => {
  const r = rig();
  const cockpit = bootSupplyCockpit(r.env);
  await cockpit.refresh();
  await flush();
  const rows = r.host.byClass("cockpit-agent-session");
  assert.equal(rows.length, 2, "one row per engine agent instance");
  assert.equal(rows[0]?.getAttribute("data-agent-instance-key"), "ai-new", "newest-updated run first");
  assert.equal(r.host.byData("summary", "agent-history").length, 1);
  assert.deepEqual(r.errors, []);
});

test("selecting a run renders its engine history keyed by agentInstanceKey", async () => {
  const r = rig();
  const cockpit = bootSupplyCockpit(r.env);
  await cockpit.refresh();
  await flush();

  await cockpit.viewAgentHistory("ai-old");
  await flush();
  assert.equal(r.requestedHistoryKey, "ai-old", "history fetched by agent-instance key, not a stream id");
  assert.equal(cockpit.currentAgentInstanceKey, "ai-old");
  const transcript = r.host.byClass("cockpit-agent-transcript")[0];
  assert.equal(transcript?.getAttribute("data-agent-instance-key"), "ai-old");
  assert.equal(r.host.byClass("cockpit-agent-turn-text")[0]?.text(), "did the thing");
  assert.deepEqual(r.errors, []);
});

test("clicking a run button drives viewAgentHistory", async () => {
  const r = rig();
  const cockpit = bootSupplyCockpit(r.env);
  await cockpit.refresh();
  await flush();
  const button = r.host.byClass("cockpit-agent-select").find((b) => b.getAttribute("data-agent-instance-key") === "ai-old");
  button?.dispatch("click");
  await flush();
  assert.equal(cockpit.currentAgentInstanceKey, "ai-old");
});

test("the embedded shell renders the terminal directly beneath the supply list, matching mount.js", async () => {
  const r = rig();
  bootSupplyCockpit(r.env);
  const shell = r.host.byClass("cockpit-shell")[0];
  const order = (shell?.children ?? []).map((c) => c.className);
  assert.deepEqual(order, [
    "cockpit-supply-region",
    "cockpit-terminal",
    "cockpit-agent-region",
    "cockpit-agent-detail-region",
  ]);
});

test("no agent-history panel is rendered when the engine read endpoints are unwired", async () => {
  const r = rig(false);
  const cockpit = bootSupplyCockpit(r.env);
  await cockpit.refresh();
  await flush();
  assert.equal(r.host.byClass("cockpit-agent-region").length, 0);
  assert.equal(cockpit.currentAgentInstanceKey, undefined);
});

test("fetchAgentInstances without fetchAgentHistory fails loudly (matched-pair guard)", () => {
  const r = rig(false);
  assert.throws(
    () => bootSupplyCockpit({ ...r.env, fetchAgentInstances: () => Promise.resolve(instances) }),
    /fetchAgentInstances and fetchAgentHistory must be provided together/,
  );
});

/** Hand-driven timers. Only clearTimer drops a handle, so one that survives a settled wait is a leak. */
function manualTimers() {
  const timers = new Map<number, () => void>();
  let nextId = 0;
  return {
    timers,
    env: {
      setTimer: (run: () => void) => {
        timers.set(nextId, run);
        return nextId++;
      },
      clearTimer: (handle: unknown) => {
        timers.delete(handle as number);
      },
      pastFetchTimeoutMs: 5000,
    },
  };
}

const title = (r: Rig) => r.host.byClass("cockpit-agent-region")[0]?.text() ?? "";

test("the main page lists every run as past sessions; a worker's page lists only its runs as job history", async () => {
  const r = rig();
  const askedFor: Array<string | undefined> = [];
  const cockpit = bootSupplyCockpit({
    ...r.env,
    fetchAgentInstances: (instance) => {
      askedFor.push(instance);
      return Promise.resolve(instances);
    },
  });
  await cockpit.refresh();
  await flush();
  assert.match(title(r), /Past sessions/);

  cockpit.openWorker("wk-a");
  await flush();
  assert.equal(r.host.byData("worker-detail", "wk-a").length, 1, "worker detail header rendered");
  assert.match(title(r), /Job history/);

  cockpit.back();
  await flush();
  assert.match(title(r), /Past sessions/);
  assert.deepEqual(askedFor, [undefined, "wk-a", undefined]);
});

test("a list read that lands after navigating to a worker is dropped, and the worker's runs are read", async () => {
  const r = rig();
  let releaseGlobal: ((v: AgentInstanceListReport) => void) | undefined;
  const cockpit = bootSupplyCockpit({
    ...r.env,
    fetchAgentInstances: (instance) =>
      instance === undefined
        ? new Promise((resolve) => {
            releaseGlobal = resolve;
          })
        : Promise.resolve({ page: { totalItems: 1 }, items: instances.items.slice(0, 1) }),
  });
  await cockpit.refresh();
  cockpit.openWorker("wk-a");
  releaseGlobal?.(instances);
  await flush();
  assert.match(title(r), /Job history/);
  assert.equal(r.host.byClass("cockpit-agent-session").length, 1, "only the worker's run is listed");
});

test("a hung list read never stalls the supply poll, and its timeout lets the next poll recover", async () => {
  const r = rig();
  const t = manualTimers();
  let calls = 0;
  const cockpit = bootSupplyCockpit({
    ...r.env,
    ...t.env,
    fetchAgentInstances: () => (++calls === 1 ? new Promise<AgentInstanceListReport>(() => {}) : Promise.resolve(instances)),
  });
  await cockpit.refresh();
  assert.equal(r.host.byData("worker", "wk-a").length, 1, "the live list rendered despite the hang");
  await cockpit.refresh();
  assert.equal(calls, 1, "single-flight: no stacked read");

  for (const fire of [...t.timers.values()]) fire();
  await flush();
  await flush();
  assert.equal(r.errors.length, 1, "the timeout is surfaced");
  assert.equal(t.timers.size, 0, "no timer handle leaks");
  await cockpit.refresh();
  await flush();
  assert.equal(r.host.byClass("cockpit-agent-session").length, 2, "the panel recovered");
  cockpit.dispose();
});

test("a history read that throws synchronously surfaces the error and leaks no timer", async () => {
  const r = rig();
  const t = manualTimers();
  const boom = new Error("threw synchronously");
  const cockpit = bootSupplyCockpit({
    ...r.env,
    ...t.env,
    fetchAgentHistory: () => {
      throw boom;
    },
  });
  await cockpit.viewAgentHistory("ai-old");
  assert.deepEqual(r.errors, [boom]);
  assert.equal(t.timers.size, 0);
  assert.equal(cockpit.currentAgentInstanceKey, undefined);
});

test("supply, list and history failures after dispose are not surfaced to the torn-down cockpit", async () => {
  const r = rig();
  const t = manualTimers();
  let rejectSupply: ((err: unknown) => void) | undefined;
  let supplyCalls = 0;
  const cockpit = bootSupplyCockpit({
    ...r.env,
    ...t.env,
    fetchSupply: () =>
      ++supplyCalls === 1
        ? Promise.resolve(supply)
        : new Promise((_resolve, reject) => {
            rejectSupply = reject;
          }),
    fetchAgentInstances: () => new Promise(() => {}),
    fetchAgentHistory: () => new Promise(() => {}),
  });
  await cockpit.refresh(); // leaves the list read hanging
  const viewing = cockpit.viewAgentHistory("ai-old");
  const refreshing = cockpit.refresh();
  assert.equal(t.timers.size, 2, "both history reads are bounded");
  cockpit.dispose();
  rejectSupply?.(new Error("supply died after teardown"));
  for (const fire of [...t.timers.values()]) fire();
  await Promise.all([viewing, refreshing]);
  await flush();
  assert.deepEqual(r.errors, []);
});

test("clicking a worker name opens its detail page", async () => {
  const r = rig();
  const cockpit = bootSupplyCockpit(r.env);
  await cockpit.refresh();
  r.host.byClass("cockpit-worker")[0]?.dispatch("click");
  await flush();
  assert.deepEqual(cockpit.currentRoute, { kind: "worker", instance: "wk-a" });
  assert.equal(r.host.byData("worker-detail", "wk-a").length, 1);
});

for (const [name, leave] of [
  ["another worker", (c: ReturnType<typeof bootSupplyCockpit>) => c.openWorker("wk-b")],
  ["the main page", (c: ReturnType<typeof bootSupplyCockpit>) => c.back()],
] as const) {
  test(`leaving a worker's page for ${name} drops its run list, open conversation and in-flight detail read`, async () => {
    const r = rig();
    let release: (() => void) | undefined;
    let hold = false;
    const cockpit = bootSupplyCockpit({
      ...r.env,
      fetchAgentHistory: () =>
        hold
          ? new Promise((resolve) => {
              release = () => resolve(history);
            })
          : Promise.resolve(history),
    });
    const children = (cls: string) => r.host.byClass(cls)[0]?.children.length;
    await cockpit.refresh();
    cockpit.openWorker("wk-a");
    await flush();
    await cockpit.viewAgentHistory("ai-old");
    await flush();
    assert.equal(children("cockpit-agent-detail-region"), 1, "worker A's conversation is open");
    hold = true;
    const late = cockpit.viewAgentHistory("ai-old");
    leave(cockpit);
    assert.equal(children("cockpit-agent-detail-region"), 0, "the conversation is gone at once");
    assert.equal(children("cockpit-agent-region"), 0, "so is the run list");
    assert.equal(cockpit.currentAgentInstanceKey, undefined);
    release?.();
    await late;
    await flush();
    assert.equal(children("cockpit-agent-detail-region"), 0, "worker A's late read never renders on the new page");
    assert.equal(cockpit.currentAgentInstanceKey, undefined);
  });
}

test("a slower read of an earlier selection never replaces a newer one", async () => {
  const r = rig();
  let releaseOld: (() => void) | undefined;
  const cockpit = bootSupplyCockpit({
    ...r.env,
    fetchAgentHistory: (key) =>
      key === "ai-old"
        ? new Promise((resolve) => {
            releaseOld = () => resolve(history);
          })
        : Promise.resolve({ ...history, agentInstanceKey: key }),
  });
  const slow = cockpit.viewAgentHistory("ai-old");
  await cockpit.viewAgentHistory("ai-new");
  releaseOld?.();
  await slow;
  assert.equal(cockpit.currentAgentInstanceKey, "ai-new");
});

test("an open run that finishes is read again until its history is final, without superseding a newer selection", async () => {
  const r = rig();
  let listed = "THINKING";
  let served = { status: "THINKING", text: "still running" };
  let hold = false;
  let release: (() => void) | undefined;
  const reads: string[] = [];
  const run = (agentInstanceKey: string, status: string) => ({ agentInstanceKey, status, processInstanceKey: "pi-1" });
  const cockpit = bootSupplyCockpit({
    ...r.env,
    fetchAgentInstances: () => Promise.resolve({ page: { totalItems: 2 }, items: [run("ai-a", listed), run("ai-b", listed)] }),
    fetchAgentHistory: (key) => {
      reads.push(key);
      const items = history.items.map((i) => ({ ...i, agentInstanceKey: key, content: [{ contentType: "TEXT", text: served.text }] }));
      const report: AgentHistoryReport = { ...history, agentInstanceKey: key, instance: run(key, served.status), items };
      if (!hold) return Promise.resolve(report);
      return new Promise((resolve) => {
        release = () => resolve(report);
      });
    },
  });
  const poll = async () => {
    await cockpit.refresh();
    await flush();
  };
  const turn = () => r.host.byClass("cockpit-agent-turn-text")[0];
  await poll();
  await cockpit.viewAgentHistory("ai-a");
  await poll();
  assert.deepEqual(reads, ["ai-a"], "a running run is not re-read");

  listed = "COMPLETED";
  const stale = turn();
  await poll();
  assert.deepEqual(reads, ["ai-a", "ai-a"], "one re-read per list refresh");
  assert.equal(turn(), stale, "an unchanged re-read keeps the rendered turns");

  hold = true;
  const picking = cockpit.viewAgentHistory("ai-b");
  await poll();
  assert.deepEqual(reads, ["ai-a", "ai-a", "ai-b"], "no re-read while a newer selection loads");
  hold = false;
  served = { status: "COMPLETED", text: "the final turn" };
  release?.();
  await picking;
  await flush();
  assert.equal(cockpit.currentAgentInstanceKey, "ai-b");
  assert.equal(turn()?.text(), "the final turn");
  const settled = reads.length;
  await poll();
  assert.equal(reads.length, settled, "a final history is not read again");
  assert.deepEqual(r.errors, []);
});

test("an open run that parks is read again until its last turns show, and not while it stays parked", async () => {
  const r = rig();
  let listed = "THINKING";
  let served = { status: "THINKING", text: "still running" };
  const reads: string[] = [];
  const run = (status: string) => ({ agentInstanceKey: "ai-a", status, processInstanceKey: "pi-1" });
  const cockpit = bootSupplyCockpit({
    ...r.env,
    fetchAgentInstances: () => Promise.resolve({ page: { totalItems: 1 }, items: [run(listed)] }),
    fetchAgentHistory: (key) => {
      reads.push(key);
      const items = history.items.map((i) => ({ ...i, agentInstanceKey: key, content: [{ contentType: "TEXT", text: served.text }] }));
      return Promise.resolve({ ...history, agentInstanceKey: key, instance: run(served.status), items });
    },
  });
  const poll = async () => {
    await cockpit.refresh();
    await flush();
  };
  await poll();
  await cockpit.viewAgentHistory("ai-a");
  await poll();
  assert.equal(reads.length, 1, "a running run is not re-read");

  // The job ended and the process waits on a human: the run goes IDLE, never COMPLETED.
  listed = "IDLE";
  await poll();
  assert.equal(reads.length, 2);
  served = { status: "IDLE", text: "the last turn" };
  await poll();
  assert.equal(r.host.byClass("cockpit-agent-turn-text")[0]?.text(), "the last turn");
  await poll();
  assert.equal(reads.length, 3, "a run that stays parked is not read again");
  assert.deepEqual(r.errors, []);
});
