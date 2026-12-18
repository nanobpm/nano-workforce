// #1368 — the deployed Cockpit (pages/cockpit/mount.js) must not saturate the engine with agent-history
// searches. Driven on Node with a linkedom DOM, a stub fetch and FAKE timers (setTimeout + Date):
//   • the agent-history list refreshes on its own slow interval, not every supply tick;
//   • all polling pauses while the document is hidden and resumes with one immediate refresh;
//   • a slow response stretches the next interval and a fast one restores it.
import { mock, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { parseHTML } from "linkedom";

class StubWebSocket {
  binaryType = "";
  addEventListener(): void {}
  send(): void {}
  close(): void {}
}

const SUPPLY_MS = 2_000;
const AGENT_MS = 20_000;
const MAX_MS = 120_000;

interface Env {
  readonly calls: { supply: number; agents: number; transcripts: number };
  setTranscriptLatency(ms: number): void;
  setAgentLatency(ms: number): void;
  setSupplyLatency(ms: number): void;
  setSupplyResponder(fn: (call: number) => { latency: number; body: unknown }): void;
  setHidden(hidden: boolean): void;
  restore(): void;
}

function installEnv(): Env {
  const { window, document } = parseHTML("<!doctype html><html><body><main id='root'></main></body></html>");
  let hidden = false;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, location: g.location, WebSocket: g.WebSocket, fetch: g.fetch };
  const calls = { supply: 0, agents: 0, transcripts: 0 };
  let transcriptLatency = 0;
  let agentLatency = 0;
  let supplyLatency = 0;
  let supplyResponder: ((call: number) => { latency: number; body: unknown }) | undefined;
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  g.window = window;
  g.document = document;
  g.location = { hash: "", href: "http://app.test/cockpit/", pathname: "/cockpit/", search: "" };
  g.WebSocket = StubWebSocket;
  g.fetch = (raw: unknown) => {
    const url = String(raw);
    if (url.includes("/supply")) {
      calls.supply++;
      if (supplyResponder !== undefined) {
        const r = supplyResponder(calls.supply);
        return new Promise((resolve) => setTimeout(() => resolve(ok(r.body)), r.latency));
      }
      const body = ok({ leaves: [], correlations: [] });
      if (supplyLatency === 0) return Promise.resolve(body);
      return new Promise((resolve) => setTimeout(() => resolve(body), supplyLatency));
    }
    if (url.includes("/agent-instances")) {
      calls.agents++;
      const body = ok({ items: [], page: { totalItems: 0 } });
      if (agentLatency === 0) return Promise.resolve(body);
      return new Promise((resolve) => setTimeout(() => resolve(body), agentLatency));
    }
    if (url.includes("/transcripts")) {
      calls.transcripts++;
      const body = ok({ sessions: [] });
      if (transcriptLatency === 0) return Promise.resolve(body);
      return new Promise((resolve) => setTimeout(() => resolve(body), transcriptLatency));
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
  return {
    calls,
    setAgentLatency: (ms) => {
      agentLatency = ms;
    },
    setTranscriptLatency: (ms) => {
      transcriptLatency = ms;
    },
    setSupplyResponder: (fn) => {
      supplyResponder = fn;
    },
    setSupplyLatency: (ms) => {
      supplyLatency = ms;
    },
    setHidden: (h) => {
      hidden = h;
      document.dispatchEvent(new window.Event("visibilitychange"));
    },
    restore: () => Object.assign(g, saved),
  };
}

/** Let pending promise chains settle (real microtask/IO turns; only setTimeout + Date are faked). */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Advance fake time in supply-tick steps, flushing promise work between steps. */
async function advance(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 500) {
    mock.timers.tick(500);
    await flush();
  }
}

const OPTS = {
  reportUrl: "http://app.test/app/api/agentic/supply",
  transcriptsUrl: "http://app.test/app/api/agentic/transcripts",
  agentInstancesUrl: "http://app.test/app/api/agentic/agent-instances",
  relayUrl: "ws://app.test/agentic",
  refreshMs: SUPPLY_MS,
  agentHistoryRefreshMs: AGENT_MS,
  agentHistoryMaxMs: MAX_MS,
};

async function withCockpit(fn: (env: Env) => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const env = installEnv();
  const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
  const handle = mountCockpit(document.getElementById("root"), OPTS);
  try {
    await flush();
    await fn(env);
  } finally {
    handle.dispose();
    env.restore();
    mock.timers.reset();
  }
}

test("agent history refreshes at its own interval, not on every 2 s supply tick", async () => {
  await withCockpit(async (env) => {
    assertEquals(env.calls.agents, 1, "one immediate agent-history read on mount");
    await advance(AGENT_MS - SUPPLY_MS);
    assert(env.calls.supply >= 9, `supply keeps its 2 s cadence (${env.calls.supply})`);
    assertEquals(env.calls.agents, 1, "no agent-history search before the interval elapses");
    await advance(2 * SUPPLY_MS);
    assertEquals(env.calls.agents, 2, "one more search once the interval elapsed");
    await advance(60_000);
    assert(env.calls.agents <= 5, `at most ~one search per 20 s (${env.calls.agents})`);
  });
});

test("polling stops while hidden and resumes with one immediate refresh when visible", async () => {
  await withCockpit(async (env) => {
    env.setHidden(true);
    await flush();
    const before = { ...env.calls };
    await advance(5 * 60_000);
    assertEquals(env.calls, before, "no supply or agent-history fetch while hidden");
    env.setHidden(false);
    await flush();
    assertEquals(env.calls.supply, before.supply + 1, "one immediate supply refresh on visible");
    assertEquals(env.calls.agents, before.agents + 1, "one immediate agent-history refresh on visible");
    await advance(SUPPLY_MS);
    assertEquals(env.calls.agents, before.agents + 1, "then back on the slow agent-history cadence");
  });
});

test("a supply response that settles after the tab is hidden launches no follow-up request", async () => {
  await withCockpit(async (env) => {
    env.setSupplyLatency(1_000);
    await advance(AGENT_MS); // a supply fetch whose agent-history follow-up is due is now in flight
    const before = { ...env.calls };
    env.setHidden(true);
    await advance(5 * 60_000); // the in-flight supply response settles while hidden
    assertEquals(env.calls.agents, before.agents, "no agent-history search launched while hidden");
    assertEquals(env.calls.supply, before.supply, "no further supply fetch while hidden");
  });
});

test("an agent-history read in flight on visible cannot swallow the visibility-triggered refresh", async () => {
  await withCockpit(async (env) => {
    env.setAgentLatency(3_000);
    await advance(AGENT_MS + SUPPLY_MS); // the 2nd search is in flight
    assertEquals(env.calls.agents, 2);
    env.setHidden(true);
    await flush();
    env.setHidden(false); // resumes while that search is still outstanding
    await flush();
    env.setAgentLatency(0);
    await advance(4_000); // the in-flight read settles; the queued refresh must still fire promptly
    assertEquals(env.calls.agents, 3, "visibility refresh preserved, not deferred by a full interval");
  });
});

test("a history refresh queued then settled while hidden does not double the visibility refresh", async () => {
  await withCockpit(async (env) => {
    env.setAgentLatency(3_000);
    await advance(AGENT_MS + SUPPLY_MS); // the 2nd search is in flight
    env.setHidden(true);
    await flush();
    env.setHidden(false); // queues a refresh behind the outstanding read
    await flush();
    env.setHidden(true); // ...which then settles while hidden, leaving the queued flag set
    await advance(5_000);
    env.setAgentLatency(0);
    const before = env.calls.agents;
    env.setHidden(false);
    await advance(SUPPLY_MS);
    assertEquals(env.calls.agents, before + 1, "returning to the tab performs one list refresh, not two");
  });
});

test("a transcript refresh queued then settled while hidden does not double the visibility refresh", async () => {
  await withCockpit(async (env) => {
    env.setTranscriptLatency(3_000);
    await advance(2 * SUPPLY_MS); // a transcripts fetch is in flight and a later supply tick queued another
    env.setHidden(true);
    await advance(5_000); // the outstanding fetch settles while hidden, leaving the queued flag set
    env.setTranscriptLatency(0);
    const before = env.calls.transcripts;
    env.setHidden(false);
    await flush();
    await flush();
    assertEquals(env.calls.transcripts, before + 1, "returning to the tab fetches transcripts once, not twice");
  });
});

test("a slow response stretches the next agent-history interval; a fast one restores it", async () => {
  await withCockpit(async (env) => {
    // The mount-time read was fast. Make the next one take 10 s → next delay = min(max, 5 × 10 s) = 50 s.
    env.setAgentLatency(10_000);
    await advance(AGENT_MS + SUPPLY_MS); // the 2nd search starts
    assertEquals(env.calls.agents, 2);
    await advance(10_000); // …and settles 10 s later
    env.setAgentLatency(0);
    await advance(40_000 - SUPPLY_MS); // still within the stretched 50 s
    assertEquals(env.calls.agents, 2, "slow response stretched the interval past the 20 s base");
    await advance(10_000 + 2 * SUPPLY_MS);
    assertEquals(env.calls.agents, 3, "the stretched interval elapsed");
    // That one was fast → the base 20 s interval is restored.
    await advance(AGENT_MS + 2 * SUPPLY_MS);
    assertEquals(env.calls.agents, 4, "a fast response restored the base interval");
  });
});

test("nextAgentHistoryDelay: base floor, slow stretch, failure doubling, cap", async () => {
  const { nextAgentHistoryDelay } = await import("../../../pages/cockpit/mount.js");
  const p = { baseMs: AGENT_MS, maxMs: MAX_MS, prevDelayMs: AGENT_MS };
  assertEquals(nextAgentHistoryDelay({ ...p, durationMs: 100, failed: false }), AGENT_MS);
  assertEquals(nextAgentHistoryDelay({ ...p, durationMs: 10_000, failed: false }), 50_000);
  assertEquals(nextAgentHistoryDelay({ ...p, durationMs: 60_000, failed: false }), MAX_MS);
  assertEquals(nextAgentHistoryDelay({ ...p, durationMs: 1, failed: true }), 40_000);
  assertEquals(nextAgentHistoryDelay({ ...p, prevDelayMs: 100_000, durationMs: 1, failed: true }), MAX_MS);
});

test("overlapping supply fetches resolving out of order: the stale response never overwrites newer state", async () => {
  await withCockpit(async (env) => {
    const workers = (n: number) => Array.from({ length: n }, (_, i) => ({ instance: `w${i}`, live: true, staleMs: 0 }));
    // The next fetch (old) is slow and reports 2 workers; the one started on resume (new) is fast with 1.
    const first = env.calls.supply + 1;
    env.setSupplyResponder((call) =>
      call === first
        ? { latency: 5_000, body: { workers: workers(2), correlations: [] } }
        : // later polls never settle within the test, so only the old/new pair can render
          { latency: call === first + 1 ? 100 : 600_000, body: { workers: workers(1), correlations: [] } },
    );
    await advance(SUPPLY_MS);
    assertEquals(env.calls.supply, first, "the slow (old) fetch is in flight");
    env.setHidden(true);
    await flush();
    env.setHidden(false);
    await flush();
    await advance(500);
    const summary = () => document.querySelector("[data-summary='supply']")?.textContent;
    assertEquals(summary(), "1/1 live", "the newer fetch applied");
    await advance(5_000);
    assertEquals(summary(), "1/1 live", "the older fetch resolving late is dropped");
  });
});
