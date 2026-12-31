// #660 — the DEPLOYED browser adapter (pages/cockpit/mount.js) renders the transcript for a live
// drill, and NEVER surfaces a raw `nwfTranscriptEvent` chunk verbatim.
//
// This drives mount.js end-to-end on Node against a real (linkedom) DOM, a stub relay WebSocket, and a
// stub `fetch`, so it exercises the actual live-drill sink wiring, which used to write relay chunks
// straight to xterm. It also asserts the rendered transcript
// region sits directly beneath the Workers — supply table.
import { mock, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { encodeFrame } from "@nanobpm/agentic/protocol";
import { parseHTML } from "linkedom";
import { TRANSCRIPT_EVENT_MARKER, TRANSCRIPT_EVENT_VERSION } from "@nanobpm/agentic/transcript";

function envChunk(kind: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ [TRANSCRIPT_EVENT_MARKER]: TRANSCRIPT_EVENT_VERSION, kind, ...extra });
}

/** A stub browser WebSocket that records instances and lets a test drive open + inbound frames by hand. */
class StubWebSocket {
  static readonly instances: StubWebSocket[] = [];
  binaryType = "";
  readonly url: string;
  readonly #listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(url: string) {
    this.url = url;
    StubWebSocket.instances.push(this);
  }
  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(handler);
    this.#listeners.set(type, list);
  }
  send(): void {}
  close(): void {}
  fireOpen(): void {
    for (const h of this.#listeners.get("open") ?? []) h({});
  }
  /** Deliver one relay frame (as the browser would: an ArrayBuffer message event). */
  deliver(frame: unknown): void {
    const bytes = encodeFrame(frame as never);
    for (const h of this.#listeners.get("message") ?? []) h({ data: bytes.buffer });
  }
}

/** Install a linkedom DOM + stub WebSocket/fetch as globals mount.js reads; returns a cleanup fn. */
function installEnv(fetchImpl: (url: string) => Promise<unknown>): () => void {
  const { window, document } = parseHTML("<!doctype html><html><body><main id='root'></main></body></html>");
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    location: g.location,
    WebSocket: g.WebSocket,
    fetch: g.fetch,
  };
  g.window = window;
  g.document = document;
  g.location = { hash: "", href: "http://app.test/cockpit/", pathname: "/cockpit/", search: "" };
  g.WebSocket = StubWebSocket;
  g.fetch = (url: unknown) => fetchImpl(String(url));
  StubWebSocket.instances.length = 0;
  return () => {
    g.window = saved.window;
    g.document = saved.document;
    g.location = saved.location;
    g.WebSocket = saved.WebSocket;
    g.fetch = saved.fetch;
  };
}

const SUPPLY = { leaves: [], correlations: [] };

/** A fetch stub answering the supply poll and an empty engine history list. */
function fetchStub() {
  return (url: string): Promise<unknown> => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok(SUPPLY);
    if (url.includes("/agent-instances")) return ok({ items: [], page: { totalItems: 0 } });
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
}

const OPTS = {
  reportUrl: "http://app.test/app/api/agentic/supply",
  agentInstancesUrl: "http://app.test/app/api/agentic/agent-instances",
  relayUrl: "ws://app.test/agentic",
  refreshMs: 1_000_000, // effectively disable the self-scheduling poll; we dispose() at the end.
};

test("the rendered transcript region sits directly beneath the Workers — supply table", async () => {
  const restore = installEnv(fetchStub());
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    const shell = document.querySelector(".cockpit-shell");
    const order = [...(shell?.children ?? [])].map((c: { className: string }) => c.className);
    assertEquals(order, [
      "cockpit-focus",
      "cockpit-supply-region",
      "cockpit-terminal",
      "cockpit-agent-region",
      "cockpit-agent-detail-region",
    ]);
    handle.dispose();
  } finally {
    restore();
  }
});

// #802 — the DEPLOYED browser twin (mount.js) must surface a STALE harness as a distinct badge, and
// a healthy one with none. The typed renderer (`supply-render.ts`) has its own test, but the twin is
// hand-maintained and previously had no non-empty supply-row coverage, so it could silently stop
// surfacing stale harnesses while the typed test stayed green.
test("#802: mount.js renders a stale-harness badge for a stale worker and none for a healthy one", async () => {
  const worker = (instance: string, harnessStale: boolean, harnessProtocol?: number) => ({
    instance,
    identity: "senior",
    stream: instance,
    family: "senior",
    host: "h1",
    jobKeys: [],
    live: true,
    staleMs: 0,
    harnessStale,
    ...(harnessProtocol !== undefined ? { harnessProtocol } : {}),
  });
  const workers = [worker("wk-stale", true, 0), worker("wk-ok", false, 3)];
  const report = { count: workers.length, workers, leaves: [{ token: "senior", workers }], correlations: [] };
  const restore = installEnv((url) => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok(report);
    if (url.includes("/agent-instances")) return ok({ items: [], page: { totalItems: 0 } });
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  });
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await handle.refresh();
      const staleRow = document.querySelector('.cockpit-supply-worker[data-worker="wk-stale"]');
      const okRow = document.querySelector('.cockpit-supply-worker[data-worker="wk-ok"]');
      assert(staleRow != null && okRow != null, "both worker rows rendered");
      const badge = staleRow?.querySelector('.cockpit-supply-harness-stale[data-harness-stale="true"]');
      assert(badge != null, "the stale worker carries the harness-stale badge");
      assertEquals(badge?.textContent, "stale harness (v0)", "the badge shows the advertised protocol");
      assertEquals(
        okRow?.querySelector(".cockpit-supply-harness-stale"),
        null,
        "the healthy worker carries no harness-stale badge",
      );
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("live drill renders the transcript — a nwfTranscriptEvent chunk is never surfaced verbatim", async () => {
  const restore = installEnv(fetchStub());
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    handle.drill("job:live");
    const socket = StubWebSocket.instances[0];
    assert(socket !== undefined, "a relay socket was opened for the drill");
    socket.fireOpen();
    socket.deliver({ lane: "control", family: "relay", seq: 0, payload: { op: "subscribed", stream: "job:live", gap: false, nextOffset: 0 } });
    socket.deliver({
      lane: "bulk",
      family: "relay",
      seq: 1,
      payload: { stream: "job:live", offset: 0, chunk: envChunk("message", { role: "assistant", text: "hello from the agent" }) },
    });

    const host = document.querySelector('[data-terminal="host"]');
    const rendered = host?.querySelector(".cockpit-transcript-derived");
    assert(rendered != null, "the derived transcript is rendered into the terminal host");
    assert((host?.textContent ?? "").includes("hello from the agent"), "the message text is rendered");
    assert(!(host?.textContent ?? "").includes(TRANSCRIPT_EVENT_MARKER), "the raw nwfTranscriptEvent marker is never shown");
    assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "live");
    handle.dispose();
  } finally {
    restore();
  }
});

// Engine-native SETTLED agent-history panel (issue #745/#747): the browser twin renders the run list
// from /agent-instances and a selected run's turns from /agent-instances/{key}/history, keyed by the
// agent-instance key — never a relay stream id. mount.js has no byte-drift guard, so this behaviour
// test is the browser twin's coverage.
test("agent-history panel renders the engine run list and a selected run's turns", async () => {
  const instances = {
    page: { totalItems: 1 },
    items: [
      {
        agentInstanceKey: "ai-42",
        status: "COMPLETED",
        processInstanceKey: "pi-1",
        elementId: "implement-task",
        completionDate: "2024-01-01T00:00:00Z",
        metrics: { inputTokens: 1500, outputTokens: 340, modelCalls: 3, toolCalls: 2 },
      },
    ],
  };
  const history = {
    agentInstanceKey: "ai-42",
    page: { totalItems: 1 },
    instance: instances.items[0],
    items: [
      {
        historyItemKey: "h-0",
        agentInstanceKey: "ai-42",
        loopIteration: 0,
        role: "ASSISTANT",
        commitStatus: "COMMITTED",
        content: [{ contentType: "TEXT", text: "did the thing" }],
        toolCalls: [{ toolCallId: "t-1", toolName: "grep", elementId: "tool", arguments: {} }],
        metrics: { inputTokens: 12, outputTokens: 4, reasoningTokenCount: 0, cacheCreationTokenCount: 0, cacheReadTokenCount: 0, durationMs: 900 },
        producedAt: "2024-05-01T12:34:56.789Z",
      },
    ],
  };
  const requested: string[] = [];
  const restore = installEnv((url) => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok(SUPPLY);
    if (/\/agent-instances\/[^/]+\/history/.test(url)) {
      requested.push(url);
      return ok(history);
    }
    if (url.includes("/agent-instances")) return ok(instances);
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  });
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await handle.refresh();
      // refresh() kicks the agent-history list fetch fire-and-forget; let it settle.
      await new Promise((r) => setTimeout(r, 0));
      const row = document.querySelector('.cockpit-agent-session[data-agent-instance-key="ai-42"]');
      assert(row != null, "the engine agent run is listed");

      await handle.viewAgentHistory("ai-42");
      assert(requested.some((u) => u.includes("/agent-instances/ai-42/history")), `history fetched by key (saw: ${requested.join(", ")})`);
      const transcript = document.querySelector('.cockpit-agent-transcript[data-agent-instance-key="ai-42"]');
      assert(transcript != null, "the selected run's history rendered");
      assert((transcript?.textContent ?? "").includes("did the thing"), "the turn text rendered");
      assert((transcript?.textContent ?? "").includes("grep"), "the tool call rendered");
      // #831 — each turn renders as a collapsed native <details> whose <summary> heading carries the
      // UTC timestamp. Assert the browser twin mirrors the typed renderer so mount.js can't regress.
      const turn = transcript?.querySelector(".cockpit-agent-turn");
      assertEquals(turn?.tagName?.toLowerCase(), "details", "the turn is a <details>");
      assertEquals(turn?.hasAttribute("open"), false, "collapsed by default: no open attribute");
      const summary = turn?.querySelector(".cockpit-agent-turn-meta");
      assertEquals(summary?.tagName?.toLowerCase(), "summary", "the heading is a <summary>");
      const time = turn?.querySelector(".cockpit-agent-turn-time");
      assertEquals(time?.tagName?.toLowerCase(), "time", "the timestamp is a <time>");
      assertEquals(time?.textContent, "12:34:56", "the heading shows the UTC HH:MM:SS");
      assertEquals(time?.getAttribute("datetime"), "2024-05-01T12:34:56.789Z", "the <time> carries the ISO instant");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

// #745 — the browser twin must treat an empty-string tool-call elementId as ABSENT (matching the
// server SSOT `present()` in app/agentic/agent-history.ts, which drops empty elementIds), rendering
// just the tool name — never `toolName ()`.
test("agent-history tool call with an empty-string elementId renders no empty () suffix", async () => {
  const instances = {
    page: { totalItems: 1 },
    items: [{ agentInstanceKey: "ai-77", status: "COMPLETED", processInstanceKey: "pi-1", elementId: "impl" }],
  };
  const history = {
    agentInstanceKey: "ai-77",
    page: { totalItems: 1 },
    instance: instances.items[0],
    items: [
      {
        historyItemKey: "h-0",
        agentInstanceKey: "ai-77",
        loopIteration: 0,
        role: "ASSISTANT",
        commitStatus: "COMMITTED",
        content: [{ contentType: "TEXT", text: "did the thing" }],
        toolCalls: [
          { toolCallId: "t-1", toolName: "grep", elementId: "", arguments: {} },
          { toolCallId: "t-2", toolName: "view", elementId: "tool", arguments: {} },
        ],
      },
    ],
  };
  const restore = installEnv((url) => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok(SUPPLY);
    if (/\/agent-instances\/[^/]+\/history/.test(url)) return ok(history);
    if (url.includes("/agent-instances")) return ok(instances);
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  });
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await handle.refresh();
      await new Promise((r) => setTimeout(r, 0));
      await handle.viewAgentHistory("ai-77");
      const tools = [...document.querySelectorAll(".cockpit-agent-turn-tool")].map((n) => n.textContent ?? "");
      assert(tools.includes("grep"), `empty elementId renders bare tool name (saw: ${tools.join(", ")})`);
      assert(!tools.some((t) => t.includes("()")), `no empty () suffix rendered (saw: ${tools.join(", ")})`);
      assert(tools.includes("view (tool)"), `a present elementId still renders its suffix (saw: ${tools.join(", ")})`);
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

// #833 — an "Agent" grid link lands on the cockpit focused on ONE process instance. The agent may run
// in a CHILD instance (call activity), so the focus resolves the engine AgentInstances whose ROOT is
// the linked key and matches live job correlations against every instance in that tree.
const PI_ROOT = "pi-root";
const FOCUS_INSTANCE = {
  agentInstanceKey: "ai-7",
  status: "THINKING",
  processInstanceKey: "pi-child",
  rootProcessInstanceKey: PI_ROOT,
  elementId: "implement-task",
  creationDate: "2024-01-01T00:00:00Z",
};
const FOCUS_HISTORY = {
  agentInstanceKey: "ai-7",
  page: { totalItems: 1 },
  instance: FOCUS_INSTANCE,
  items: [
    {
      historyItemKey: "h-0",
      agentInstanceKey: "ai-7",
      loopIteration: 0,
      role: "ASSISTANT",
      commitStatus: "COMMITTED",
      content: [{ contentType: "TEXT", text: "working on the focused process" }],
      toolCalls: [],
    },
  ],
};

function focusStub(opts: { correlations: unknown[]; seen?: string[] }) {
  return (url: string): Promise<unknown> => {
    opts.seen?.push(url);
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok({ leaves: [], workers: [], correlations: opts.correlations });
    if (/\/agent-instances\/[^/?]+\/history/.test(url)) return ok(FOCUS_HISTORY);
    if (url.includes("/agent-instances")) {
      const root = url.includes(`rootProcessInstanceKey=${PI_ROOT}`);
      return ok(root ? { items: [FOCUS_INSTANCE], page: { totalItems: 1 } } : { items: [], page: { totalItems: 0 } });
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

test("#833: a process-focus route live-drills the worker running a job of a CHILD instance and shows its agent history", async () => {
  const restore = installEnv(focusStub({ correlations: [{ jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" }] }));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assert((document.querySelector(".cockpit-focus")?.textContent ?? "").includes(PI_ROOT), "the focus banner names the process");
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "live");
      assert(StubWebSocket.instances.length > 0, "a relay socket was opened for the focused job");
      const transcript = document.querySelector('.cockpit-agent-transcript[data-agent-instance-key="ai-7"]');
      assert((transcript?.textContent ?? "").includes("working on the focused process"), "the focused agent's history is shown");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#948: the focus live-drills a job in a child the engine has no AgentInstance for yet, via its root", async () => {
  // The common active-task case: the agent job runs in a callActivity child (`implement-cell`) that
  // has NO engine AgentInstance for the focus to discover it through, so only the correlation's
  // server-resolved root names the linked run.
  const seen: string[] = [];
  const restore = installEnv(
    focusStub({
      correlations: [{ jobKey: "j9", stream: "wk-b/j9", processInstanceKey: "pi-unlisted-child", rootProcessInstanceKey: PI_ROOT }],
      seen,
    }),
  );
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      const terminal = document.querySelector(".cockpit-terminal");
      assertEquals(terminal?.getAttribute("data-terminal-mode"), "live", "the running child job is live-drilled");
      assert(StubWebSocket.instances.length > 0, "a relay socket was opened for the focused job");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#948: every live child sharing the focused root is remembered, so a later job of the second is followed", async () => {
  // Two unlisted callActivity children run under the focused root. The focus drills into the first; the
  // second's later job carries only its own process instance and must still match.
  const state = {
    correlations: [
      { jobKey: "ja", stream: "wk-a/ja", processInstanceKey: "pi-child-a", rootProcessInstanceKey: PI_ROOT },
      { jobKey: "jb", stream: "wk-b/jb", processInstanceKey: "pi-child-b", rootProcessInstanceKey: PI_ROOT },
    ] as unknown[],
  };
  const restore = installEnv(mutableFocusStub(state));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      state.correlations = [];
      await handle.refresh();
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "idle");
      state.correlations = [{ jobKey: "jc", stream: "wk-b/jc", processInstanceKey: "pi-child-b" }];
      await handle.refresh();
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "live");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#833: with no live job, the terminal is idle and the focused run's engine history is shown", async () => {
  const seen: string[] = [];
  const restore = installEnv(focusStub({ correlations: [], seen }));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "idle");
      assert((document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("working on the focused process"));
      assert(!seen.some((u) => u.includes("/transcripts")), "the retired transcript endpoints are never called");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#833: embedded, the host page's #/cockpit/<process_key> (the grid 'Agent' link) focuses the cockpit", async () => {
  const restore = installEnv(focusStub({ correlations: [] }));
  const win = (globalThis as { window: Record<string, unknown> }).window;
  const savedParent = win.parent;
  win.parent = { location: { hash: `#/cockpit/${PI_ROOT}` } };
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assert((document.querySelector(".cockpit-focus")?.textContent ?? "").includes(PI_ROOT), "the host param focused the cockpit");
    } finally {
      handle.dispose();
    }
  } finally {
    win.parent = savedParent;
    restore();
  }
});

test("#833: no focus route → no focus banner", async () => {
  const restore = installEnv(fetchStub());
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assertEquals(document.querySelector(".cockpit-focus")?.getAttribute("data-focus"), "none");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

// #834 review — a MUTABLE fetch stub: the supply correlations and engine history can change
// between polls, so a test can model a focused live job finishing.
function mutableFocusStub(state: { correlations: unknown[]; roots?: string[]; historyText?: string }) {
  return (url: string): Promise<unknown> => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok({ leaves: [], workers: [], correlations: state.correlations });
    if (/\/agent-instances\/[^/?]+\/history/.test(url)) {
      const text = state.historyText ?? "working on the focused process";
      return ok({ ...FOCUS_HISTORY, items: [{ ...FOCUS_HISTORY.items[0], content: [{ contentType: "TEXT", text }] }] });
    }
    if (url.includes("/agent-instances")) {
      const root = (state.roots ?? [PI_ROOT]).some((r) => url.includes(`rootProcessInstanceKey=${r}`));
      return ok(root ? { items: [FOCUS_INSTANCE], page: { totalItems: 1 } } : { items: [], page: { totalItems: 0 } });
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
}

test("#834: when the auto-followed live job finishes, the focused run's history is re-read with its last turns", async () => {
  const state = {
    correlations: [{ jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" }] as unknown[],
    historyText: "still running",
  };
  const restore = installEnv(mutableFocusStub(state));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "live");
      state.correlations = [];
      state.historyText = "the final turn";
      await handle.refresh();
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "idle");
      assert((document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("the final turn"));
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("a history read started before the followed job ended never lands over the re-read", async () => {
  const state = {
    correlations: [{ jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" }] as unknown[],
    historyText: "still running",
  };
  const base = mutableFocusStub(state);
  let releaseStale: (() => void) | undefined;
  const restore = installEnv((url) => {
    const res = base(url);
    if (releaseStale !== undefined || !url.includes("/history")) return res;
    return new Promise((resolve) => {
      releaseStale = () => resolve(res);
    });
  });
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      state.correlations = [];
      state.historyText = "the final turn";
      await handle.refresh();
      await settle();
      releaseStale?.();
      await settle();
      const shown = document.querySelector(".cockpit-agent-transcript")?.textContent ?? "";
      assert(shown.includes("the final turn"), `the re-read is shown (saw: ${shown})`);
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#834: changing the focused process resets the terminal — it never keeps showing the old process's live stream", async () => {
  const state = {
    correlations: [{ jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" }] as unknown[],
  };
  const restore = installEnv(mutableFocusStub(state));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "live");
      // Focus a DIFFERENT process with no live job: the terminal must reset to idle,
      // not keep showing process A's live stream.
      handle.focus("pi-other");
      await settle();
      assert((document.querySelector(".cockpit-focus")?.textContent ?? "").includes("pi-other"), "the banner names the new focus");
      assertEquals(document.querySelector(".cockpit-terminal")?.getAttribute("data-terminal-mode"), "idle");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#834: navigating from a process route to the main route clears the focus", async () => {
  const restore = installEnv(focusStub({ correlations: [] }));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assert((document.querySelector(".cockpit-focus")?.textContent ?? "").includes(PI_ROOT), "the process route focused the cockpit");
      // Navigate away to the main route: the URL no longer selects a process, so the focus must clear
      // (the banner and background focus polls must not keep following the process the view left).
      // linkedom's dispatchEvent rejects a native Event, so construct the event from the stub window.
      (globalThis as { location: { hash: string } }).location.hash = "#/cockpit";
      const win = (globalThis as { window: { Event: new (t: string) => unknown; dispatchEvent: (e: unknown) => void } }).window;
      win.dispatchEvent(new win.Event("hashchange"));
      await settle();
      assertEquals(document.querySelector(".cockpit-focus")?.getAttribute("data-focus"), "none");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#834: a failed auto-opened history read is retried on a later poll", async () => {
  // The history read fails on the FIRST attempt (ok:false → boundedJson throws), then succeeds. The
  // focus must not latch the run as shown on the failed read: a later poll re-fires it and lands the detail.
  let historyCalls = 0;
  const state = { correlations: [] as unknown[] };
  const base = mutableFocusStub(state);
  const restore = installEnv((url: string) => {
    if (/\/agent-instances\/[^/?]+\/history/.test(url)) {
      historyCalls++;
      if (historyCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
    }
    return base(url);
  });
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    // A 1 ms agent-history interval so the very next supply poll is also an agent-history refresh
    // (#1368 runs the list on its own slower clock by default).
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const handle = mountCockpit(document.getElementById("root"), { ...OPTS, agentHistoryRefreshMs: 1, agentHistoryMaxMs: 1 });
    try {
      await settle();
      assertEquals(historyCalls, 1, "the focus auto-opened the newest run's history once");
      assert(
        (document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("working on the focused process") === false,
        "the failed read rendered nothing",
      );
      // A later poll (once the agent-history slot is due) retries the failed read; the detail now renders.
      mock.timers.tick(5);
      await handle.refresh();
      await settle();
      assert(historyCalls >= 2, "the failed auto-open was retried on a later poll");
      assert(
        (document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("working on the focused process"),
        "the retried read rendered the focused agent's history",
      );
    } finally {
      mock.timers.reset();
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#834: 'Show all' clears the focus route from the URL so a refresh does not reopen the process", async () => {
  const restore = installEnv(focusStub({ correlations: [] }));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assert((document.querySelector(".cockpit-focus")?.textContent ?? "").includes(PI_ROOT), "the process route focused the cockpit");
      // Clicking "Show all" must navigate the focus route out of the URL, not just hide the banner —
      // otherwise refreshing/sharing `#/cockpit/process/<key>` reopens the process just cleared (#834).
      const clear = document.querySelector(".cockpit-focus-clear");
      assert(clear != null, "the focus banner offers a 'Show all' control");
      const win = (globalThis as { window: { Event: new (t: string) => unknown; dispatchEvent: (e: unknown) => void } }).window;
      (clear as { dispatchEvent: (e: unknown) => void }).dispatchEvent(new win.Event("click"));
      assertEquals((globalThis as { location: { hash: string } }).location.hash, "#/cockpit", "'Show all' navigated the URL back to the cockpit root");
      // The resulting hashchange then clears the focus, exactly as a real browser navigation would.
      win.dispatchEvent(new win.Event("hashchange"));
      await settle();
      assertEquals(document.querySelector(".cockpit-focus")?.getAttribute("data-focus"), "none");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("#834: switching the focused process clears the old focus's agent-history list immediately", async () => {
  const state = { correlations: [] as unknown[] };
  const restore = installEnv(mutableFocusStub(state));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    try {
      await settle();
      assert(document.querySelector(".cockpit-agent-region .cockpit-agent-history") != null, "focus A rendered its agent-history list");
      // The switch must blank the list SYNCHRONOUSLY, not leave A's rows up until B's reads land: a click
      // on a stale A row would otherwise start a detail read under B's focus generation (#834).
      handle.focus("pi-other");
      assertEquals(document.querySelector(".cockpit-agent-region")?.childElementCount, 0, "the old focus's history list was cleared immediately on focus change");
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

test("a worker's page lists that worker's engine runs as its job history; the main page lists every run", async () => {
  const seen: string[] = [];
  const restore = installEnv(focusStub({ correlations: [], seen }));
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    const handle = mountCockpit(document.getElementById("root"), OPTS);
    const loc = (globalThis as { location: { hash: string } }).location;
    const win = (globalThis as { window: { Event: new (t: string) => unknown; dispatchEvent: (e: unknown) => void } }).window;
    const listReads = () => seen.filter((u) => u.includes("/agent-instances")).map((u) => new URL(u).searchParams.get("instance"));
    const panel = () => document.querySelector(".cockpit-agent-region")?.textContent ?? "";
    try {
      await settle();
      assert(panel().includes("Past sessions"), panel());
      loc.hash = "#/cockpit/worker/wk%2Fa";
      win.dispatchEvent(new win.Event("hashchange"));
      await settle();
      assert(panel().includes("Job history"), panel());
      loc.hash = "#/cockpit";
      win.dispatchEvent(new win.Event("hashchange"));
      await settle();
      assert(panel().includes("Past sessions"), panel());
      assertEquals(listReads(), [null, "wk/a", null]);
    } finally {
      handle.dispose();
    }
  } finally {
    restore();
  }
});

/** Set the cockpit's own hash and fire the hashchange a real navigation would. */
function navigate(hash: string): void {
  (globalThis as { location: { hash: string } }).location.hash = hash;
  const win = (globalThis as { window: { Event: new (t: string) => unknown; dispatchEvent: (e: unknown) => void } }).window;
  win.dispatchEvent(new win.Event("hashchange"));
}

for (const [name, to] of [
  ["another worker", "#/cockpit/worker/wk-b"],
  ["the main page", "#/cockpit"],
] as const) {
  test(`leaving a worker's page for ${name} drops its run list, open conversation and in-flight detail read`, async () => {
    const base = focusStub({ correlations: [] });
    let holdHistory = false;
    let release: (() => void) | undefined;
    const restore = installEnv((url) => {
      const res = base(url);
      if (holdHistory && url.includes("/history")) {
        return new Promise((resolve) => {
          release = () => resolve(res);
        });
      }
      return res;
    });
    (globalThis as { location: { hash: string } }).location.hash = "#/cockpit/worker/wk-a";
    try {
      const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
      const handle = mountCockpit(document.getElementById("root"), OPTS);
      const detail = () => document.querySelector(".cockpit-agent-detail-region");
      try {
        await settle();
        await handle.viewAgentHistory("ai-7");
        await settle();
        assertEquals(detail()?.childElementCount, 1, "worker A's conversation is open");
        holdHistory = true;
        void handle.viewAgentHistory("ai-7");
        navigate(to);
        assertEquals(detail()?.childElementCount, 0, "the conversation is gone at once");
        assertEquals(document.querySelector(".cockpit-agent-region")?.childElementCount, 0, "so is the run list");
        await settle();
        release?.();
        await settle();
        assertEquals(detail()?.childElementCount, 0, "worker A's late read never renders on the new page");
      } finally {
        handle.dispose();
      }
    } finally {
      restore();
    }
  });
}

test("a stale history read right after the focused job ended is read again until the run is final", async () => {
  const state = { correlations: [{ jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" }] as unknown[] };
  const base = mutableFocusStub(state);
  let served = { text: "still running", instance: FOCUS_INSTANCE as Record<string, unknown> };
  let reads = 0;
  const restore = installEnv((url) => {
    if (!url.includes("/history")) return base(url);
    reads++;
    const items = [{ ...FOCUS_HISTORY.items[0], content: [{ contentType: "TEXT", text: served.text }] }];
    const body = { ...FOCUS_HISTORY, generatedAt: `read-${reads}`, instance: served.instance, items };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  });
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const handle = mountCockpit(document.getElementById("root"), { ...OPTS, agentHistoryRefreshMs: 1000, agentHistoryMaxMs: 1000 });
    const poll = async () => {
      mock.timers.tick(1000);
      await handle.refresh();
      await settle();
    };
    const turn = () => document.querySelector(".cockpit-agent-turn");
    try {
      await settle();
      assertEquals(reads, 1);
      await poll();
      assertEquals(reads, 1, "a run whose job is still live is not re-read: the terminal shows it");

      // The job ends, but the server still answers from the copy it shared before the last turns.
      state.correlations = [];
      await poll();
      assert((document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("still running"));
      const stale = turn();
      const afterEnd = reads;
      await settle();
      assertEquals(reads, afterEnd, "re-reads follow the list refresh, they never chase each other");
      await poll();
      assertEquals(reads, afterEnd + 1, "one re-read per list refresh");
      assert(turn() === stale, "an unchanged re-read keeps the rendered turns");

      served = { text: "the final turn", instance: { ...FOCUS_INSTANCE, status: "COMPLETED", completionDate: "2024-01-01T01:00:00Z" } };
      await poll();
      assert((document.querySelector(".cockpit-agent-transcript")?.textContent ?? "").includes("the final turn"));
      const settled = reads;
      await poll();
      assertEquals(reads, settled, "a final history is not read again");
    } finally {
      mock.timers.reset();
      handle.dispose();
    }
  } finally {
    restore();
  }
});

/** A cockpit whose one run finishes when the test says so; `held` keeps the matching history reads pending. */
function finishingRunStub(state: { correlations: unknown[]; status: string; listed: string; text: string; readAt?: string; listedAt?: string; held?: string; release?: () => void }) {
  return (url: string): Promise<unknown> => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url.includes("/supply")) return ok({ leaves: [], workers: [], correlations: state.correlations });
    const key = /\/agent-instances\/([^/?]+)\/history/.exec(url)?.[1];
    if (key !== undefined) {
      const items = [{ ...FOCUS_HISTORY.items[0], agentInstanceKey: key, content: [{ contentType: "TEXT", text: `${key}: ${state.text}` }] }];
      const res = ok({ ...FOCUS_HISTORY, agentInstanceKey: key, instance: { ...FOCUS_INSTANCE, agentInstanceKey: key, status: state.status, lastUpdatedDate: state.readAt }, items });
      if (key !== state.held) return res;
      return new Promise((resolve) => {
        state.release = () => resolve(res);
      });
    }
    const run = { ...FOCUS_INSTANCE, status: state.listed, lastUpdatedDate: state.listedAt };
    const items = [run, { ...run, agentInstanceKey: "ai-8", creationDate: "2023-01-01T00:00:00Z" }];
    return ok({ items, page: { totalItems: items.length } });
  };
}

function clickRun(key: string): void {
  const button = document.querySelector(`.cockpit-agent-select[data-agent-instance-key="${key}"]`) as unknown as { click(): void } | null;
  assert(button != null, `run ${key} is listed`);
  button?.click();
}

const LIVE_JOB = { jobKey: "j1", stream: "wk-a/j1", processInstanceKey: "pi-child" };
for (const [name, hash, after] of [
  // Each view learns that the run is over in its own way.
  ["a focused run whose live job ended", `#/cockpit/process/${PI_ROOT}`, { correlations: [], listed: "THINKING" }],
  ["a focused run that finished while a sibling job is live", `#/cockpit/process/${PI_ROOT}`, { correlations: [LIVE_JOB], listed: "COMPLETED" }],
  ["a run on the main page", "#/cockpit", { correlations: [], listed: "COMPLETED" }],
  ["a run on a worker's page", "#/cockpit/worker/wk-a", { correlations: [], listed: "COMPLETED" }],
] as const) {
  test(`${name}, opened by hand while it ran, is read again until its history is final`, async () => {
    const state: Parameters<typeof finishingRunStub>[0] = { correlations: [LIVE_JOB], status: "THINKING", listed: "THINKING", text: "still running" };
    const seen: string[] = [];
    const base = finishingRunStub(state);
    const restore = installEnv((url) => {
      if (url.includes("/history")) seen.push(url);
      return base(url);
    });
    (globalThis as { location: { hash: string } }).location.hash = hash;
    try {
      const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
      mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
      const handle = mountCockpit(document.getElementById("root"), { ...OPTS, agentHistoryRefreshMs: 1000, agentHistoryMaxMs: 1000 });
      const poll = async () => {
        mock.timers.tick(1000);
        await handle.refresh();
        await settle();
      };
      const shown = () => document.querySelector(".cockpit-agent-transcript")?.textContent ?? "";
      try {
        await settle();
        clickRun("ai-8");
        await settle();
        assert(shown().includes("ai-8: still running"));
        const whileRunning = seen.length;
        await poll();
        assertEquals(seen.length, whileRunning, "a running run is not re-read");

        Object.assign(state, after);
        await poll();
        assert(shown().includes("ai-8: still running"), "the server still shares the copy from before the last turns");
        Object.assign(state, { status: "COMPLETED", text: "the final turn" });
        await poll();
        assert(shown().includes("ai-8: the final turn"), "the picked run, not the newest one, shows its last turns");
        const settled = seen.length;
        await poll();
        assertEquals(seen.length, settled, "a final history is not read again");
      } finally {
        mock.timers.reset();
        handle.dispose();
      }
    } finally {
      restore();
    }
  });
}

test("re-reading the open run never replaces a newer selection that is still loading", async () => {
  const state: Parameters<typeof finishingRunStub>[0] = { correlations: [LIVE_JOB], status: "THINKING", listed: "THINKING", text: "a turn" };
  const restore = installEnv(finishingRunStub(state));
  (globalThis as { location: { hash: string } }).location.hash = `#/cockpit/process/${PI_ROOT}`;
  try {
    const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const handle = mountCockpit(document.getElementById("root"), { ...OPTS, agentHistoryRefreshMs: 1000, agentHistoryMaxMs: 1000 });
    const shown = () => document.querySelector(".cockpit-agent-transcript")?.textContent ?? "";
    try {
      await settle();
      clickRun("ai-7");
      await settle();
      state.held = "ai-8";
      clickRun("ai-8");
      Object.assign(state, { correlations: [], listed: "COMPLETED" });
      mock.timers.tick(1000);
      await handle.refresh();
      await settle();
      state.release?.();
      await settle();
      assert(shown().includes("ai-8: a turn"), "the newer selection rendered");
    } finally {
      mock.timers.reset();
      handle.dispose();
    }
  } finally {
    restore();
  }
});

for (const [name, hash] of [
  ["the main page", "#/cockpit"],
  ["a worker's page", "#/cockpit/worker/wk-a"],
  ["a focused process", `#/cockpit/process/${PI_ROOT}`],
] as const) {
  test(`a run opened on ${name} is read again each time it parks, and not while it stays parked`, async () => {
    const state: Parameters<typeof finishingRunStub>[0] = { correlations: [LIVE_JOB], status: "THINKING", listed: "THINKING", text: "still running" };
    const seen: string[] = [];
    const base = finishingRunStub(state);
    const restore = installEnv((url) => {
      if (url.includes("/history")) seen.push(url);
      return base(url);
    });
    (globalThis as { location: { hash: string } }).location.hash = hash;
    try {
      const { mountCockpit } = await import("../../../pages/cockpit/mount.js");
      mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
      const handle = mountCockpit(document.getElementById("root"), { ...OPTS, agentHistoryRefreshMs: 1000, agentHistoryMaxMs: 1000 });
      const poll = async () => {
        mock.timers.tick(1000);
        await handle.refresh();
        await settle();
      };
      const shown = () => document.querySelector(".cockpit-agent-transcript")?.textContent ?? "";
      try {
        await settle();
        clickRun("ai-8");
        await settle();
        for (const [turn, at] of [
          ["the turn before the human task", "2024-03-01T00:00:00Z"],
          ["the turn after the human task", "2024-03-02T00:00:00Z"],
        ]) {
          // The job ended and the process waits on a human: the run goes IDLE, never COMPLETED.
          Object.assign(state, { correlations: [], listed: "IDLE", listedAt: at });
          await poll();
          assert(!shown().includes(turn), "the server still shares the copy from before the last turns");
          Object.assign(state, { status: "IDLE", readAt: at, text: turn });
          await poll();
          assert(shown().includes(`ai-8: ${turn}`), "the parked run shows its last turns");
          const parked = seen.length;
          await poll();
          await poll();
          assertEquals(seen.length, parked, "a run that stays parked is not read again");
          // The human answers and the same run resumes: what was read while it was parked was not final.
          Object.assign(state, { correlations: [LIVE_JOB], listed: "THINKING" });
          await poll();
          assertEquals(seen.length, parked, "a resumed run is not read again while it works");
        }
      } finally {
        mock.timers.reset();
        handle.dispose();
      }
    } finally {
      restore();
    }
  });
}
