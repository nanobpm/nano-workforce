// Pure view-model tests for the cockpit engine-native agent-history view (issue #745/#747).
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AgentHistory as AgentHistoryReport,
  AgentInstanceList as AgentInstanceListReport,
} from "../../../nano-generated/api-io.d.ts";
import { agentHistoryView, agentRunRevision, agentSessionsView, openHistoryOutdated } from "./agent-history-view.ts";

const list = (items: AgentInstanceListReport["items"]): AgentInstanceListReport => ({
  items,
  page: { totalItems: items.length },
});

test("agentSessionsView labels, rolls up metrics, and sorts newest-captured first", () => {
  const view = agentSessionsView(
    list([
      {
        agentInstanceKey: "old",
        status: "COMPLETED",
        processInstanceKey: "pi-1",
        processDefinitionId: "feature",
        elementId: "implement-task",
        completionDate: "2024-01-01T00:00:00Z",
        metrics: { inputTokens: 1500, outputTokens: 340, modelCalls: 3, toolCalls: 5 },
      },
      {
        agentInstanceKey: "new",
        status: "THINKING",
        processInstanceKey: "pi-2",
        lastUpdatedDate: "2024-02-01T00:00:00Z",
      },
    ]),
  );
  assert.deepEqual(
    view.sessions.map((s) => s.agentInstanceKey),
    ["new", "old"],
  );
  const old = view.sessions[1];
  assert.equal(old?.label, "feature \u00b7 implement-task \u00b7 inst pi-1");
  assert.equal(old?.metrics, "1.5k in \u00b7 340 out \u00b7 3 calls \u00b7 5 tools");
  assert.equal(old?.capturedAt, "2024-01-01T00:00:00Z");
  // No metrics reported -> no metrics string.
  assert.equal(view.sessions[0]?.metrics, undefined);
});

test("agentHistoryView projects turns in transport order with text, tool calls and per-turn metrics", () => {
  const report: AgentHistoryReport = {
    agentInstanceKey: "ai-1",
    page: { totalItems: 2 },
    instance: {
      agentInstanceKey: "ai-1",
      status: "COMPLETED",
      processInstanceKey: "pi-1",
      metrics: { inputTokens: 20, outputTokens: 8, modelCalls: 2, toolCalls: 1 },
    },
    items: [
      {
        historyItemKey: "h-0",
        agentInstanceKey: "ai-1",
        loopIteration: 0,
        role: "USER",
        commitStatus: "COMMITTED",
        content: [{ contentType: "TEXT", text: "do the thing" }],
        toolCalls: [],
      },
      {
        historyItemKey: "h-1",
        agentInstanceKey: "ai-1",
        loopIteration: 1,
        role: "ASSISTANT",
        commitStatus: "COMMITTED",
        content: [
          { contentType: "TEXT", text: "on it" },
          { contentType: "OBJECT", object: { ignored: true } },
        ],
        toolCalls: [{ toolCallId: "t-1", toolName: "grep", elementId: "tool", arguments: {} }],
        metrics: {
          inputTokens: 12,
          outputTokens: 4,
          reasoningTokenCount: 0,
          cacheCreationTokenCount: 0,
          cacheReadTokenCount: 0,
          durationMs: 900,
        },
      },
    ],
  };
  const view = agentHistoryView(report);
  assert.equal(view.count, 2);
  assert.equal(view.instance?.metrics, "20 in \u00b7 8 out \u00b7 2 calls \u00b7 1 tools");
  assert.equal(view.turns[0]?.text, "do the thing");
  // OBJECT blocks drop out of the rendered text; only TEXT joins.
  assert.equal(view.turns[1]?.text, "on it");
  assert.equal(view.turns[1]?.toolCalls[0]?.toolName, "grep");
  assert.equal(view.turns[1]?.metrics, "12 in \u00b7 4 out \u00b7 900ms");
});

test("agentHistoryView carries each turn's producedAt timestamp (absent when unreported)", () => {
  const view = agentHistoryView({
    agentInstanceKey: "ai-1",
    page: { totalItems: 2 },
    items: [
      { historyItemKey: "h-0", agentInstanceKey: "ai-1", loopIteration: 0, role: "USER", commitStatus: "COMMITTED", content: [], toolCalls: [], producedAt: "2024-05-01T12:34:56.789Z" },
      { historyItemKey: "h-1", agentInstanceKey: "ai-1", loopIteration: 1, role: "ASSISTANT", commitStatus: "COMMITTED", content: [], toolCalls: [] },
    ],
  });
  assert.equal(view.turns[0]?.producedAt, "2024-05-01T12:34:56.789Z");
  // UTC: the heading is locale-free, so the expected value is fixed regardless of the runner's timezone.
  assert.equal(view.turns[0]?.time, "12:34:56");
  assert.equal(view.turns[1]?.producedAt, undefined);
  assert.equal(view.turns[1]?.time, undefined);
});

test("agentHistoryView read-as-absence: an empty history yields zero turns", () => {
  const view = agentHistoryView({ agentInstanceKey: "ai-9", items: [], page: { totalItems: 0 } });
  assert.equal(view.count, 0);
  assert.equal(view.turns.length, 0);
  assert.equal(view.instance, undefined);
});

// --- Bash compute (issue #1556) ---
type Rec = AgentHistoryReport["items"][number];
const bash = (key: string, object?: unknown, text = "out"): Rec => ({
  historyItemKey: key,
  agentInstanceKey: "ai-c",
  loopIteration: 1,
  role: "TOOL_RESULT",
  commitStatus: "COMMITTED",
  toolCalls: [{ toolCallId: `c-${key}`, toolName: "Bash", arguments: {} }],
  content: [
    { contentType: "TEXT", text },
    ...(object !== undefined ? [{ contentType: "OBJECT" as const, object }] : []),
  ],
});
const res = (wallUs: number, userUs: number, systemUs: number, maxRssBytes: number) => ({
  kind: "nano.toolResources.v1",
  wallUs,
  userUs,
  systemUs,
  maxRssBytes,
});
const hist = (items: Rec[], totalItems = items.length): AgentHistoryReport => ({
  agentInstanceKey: "ai-c",
  page: { totalItems },
  items,
});

test("measured Bash results carry elapsed, CPU, max RSS and effective cores", () => {
  const v = agentHistoryView(hist([bash("a", res(2_000_000, 1_500_000, 500_000, 1024 * 1024 * 512))]));
  assert.deepEqual(v.turns[0]?.compute, {
    elapsed: "2.00s",
    cpu: "2.00s CPU",
    maxRss: "max RSS 512.0 MiB",
    cores: "1.00 cores",
  });
  // Raw telemetry never leaks into the transcript text.
  assert.equal(v.turns[0]?.text, "out");
  assert.equal(v.compute?.summary, "CPU 2.00s \u00b7 highest command RSS 512.0 MiB \u00b7 1/1 commands measured");
});

test("zero duration yields n/a cores, never a division by zero", () => {
  const v = agentHistoryView(hist([bash("z", res(0, 0, 0, 0))]));
  assert.equal(v.turns[0]?.compute?.cores, "cores n/a");
  assert.equal(v.compute?.measured, 1);
});

test("old workers, absent, malformed and unknown-version telemetry are unmeasured, not zero", () => {
  const v = agentHistoryView(
    hist([
      bash("old"),
      bash("bad", { ...res(1, 1, 1, 1), wallUs: -1 }),
      bash("nan", { kind: "nano.toolResources.v1", wallUs: "1" }),
      bash("v2", { kind: "nano.toolResources.v2" }),
      bash("ok", res(1_000_000, 4_000_000, 0, 2048)),
    ]),
  );
  for (const t of v.turns.slice(0, 4)) assert.equal(t.compute, undefined);
  assert.equal(v.compute?.measured, 1);
  assert.equal(v.compute?.eligible, 5);
  assert.equal(v.compute?.cpu, "4.00s");
  assert.equal(v.turns[4]?.compute?.cores, "4.00 cores");
});

test("no Bash results -> no compute header; no measured -> no CPU or RSS claims", () => {
  assert.equal(agentHistoryView(hist([])).compute, undefined);
  const v = agentHistoryView(hist([bash("old")]));
  assert.equal(v.compute?.cpu, undefined);
  assert.equal(v.compute?.highestCommandRss, undefined);
  assert.equal(v.compute?.summary, "0/1 commands measured");
});

test("failed calls are still measured; duplicate items count once; RSS is max not sum", () => {
  const a = bash("a", res(1_000_000, 1_000_000, 0, 100), "exit 1");
  const v = agentHistoryView(hist([a, a, bash("b", res(1_000_000, 1_000_000, 0, 300))]));
  assert.equal(v.compute?.eligible, 2);
  assert.equal(v.compute?.cpu, "2.00s");
  assert.equal(v.compute?.highestCommandRss, "300 B");
  // Transcript still shows every item as reported.
  assert.equal(v.count, 3);
});

test("partial and filtered histories are identified as such", () => {
  const v = agentHistoryView(hist([bash("a", res(1, 1, 1, 1))], 10), { filtered: true });
  assert.equal(v.compute?.partial, true);
  assert.equal(v.compute?.filtered, true);
  assert.match(v.compute?.summary ?? "", /partial history \u00b7 filtered history$/);
});

test("partial/filtered histories with no Bash results keep scope warnings without inventing figures", () => {
  for (const items of [[], [{ ...bash("x"), toolCalls: [] , role: "ASSISTANT" as Rec["role"] }]] as Rec[][]) {
    const v = agentHistoryView(hist(items, 10), { filtered: true });
    assert.equal(v.compute?.partial, true);
    assert.equal(v.compute?.filtered, true);
    assert.equal(v.compute?.cpu, undefined);
    assert.equal(v.compute?.highestCommandRss, undefined);
    assert.equal(v.compute?.summary, "partial history \u00b7 filtered history");
  }
  assert.equal(agentHistoryView(hist([])).compute, undefined);
});

test("openHistoryOutdated re-reads the open run only when its history may lack turns", () => {
  const run = (status: string, extra: Partial<AgentInstanceListReport["items"][number]> = {}) => ({
    agentInstanceKey: "ai-1",
    status,
    processInstanceKey: "pi-1",
    lastUpdatedDate: "2024-01-01T00:00:00Z",
    ...extra,
  });
  const outdated = (
    listed: AgentInstanceListReport["items"][number] | undefined,
    read: AgentInstanceListReport["items"][number],
    jobEnded = false,
  ) =>
    openHistoryOutdated(agentSessionsView(list(listed === undefined ? [] : [listed])).sessions, {
      agentInstanceKey: "ai-1",
      final: read.status === "COMPLETED",
      revision: agentRunRevision(read),
      jobEnded,
    });
  const metrics = { inputTokens: 1, outputTokens: 1, modelCalls: 1, toolCalls: 0 };
  for (const working of ["INITIALIZING", "TOOL_DISCOVERY", "THINKING", "TOOL_CALLING"]) {
    assert.equal(outdated(run(working), run("IDLE")), false, `${working}: turns are still coming`);
    assert.equal(outdated(run(working), run("THINKING"), true), true, `${working}: the list lags behind the ended job`);
    // A status the cockpit does not know must not leave the history stale either.
    for (const parked of ["IDLE", "UNKNOWN", "SOME_NEW_STATUS"]) {
      assert.equal(outdated(run(parked), run(working)), true, `${working} -> ${parked}`);
    }
  }
  for (const jobEnded of [false, true]) {
    assert.equal(outdated(run("IDLE"), run("IDLE"), jobEnded), false, "still parked where it was read");
    assert.equal(outdated(run("IDLE", { lastUpdatedDate: "2024-01-02T00:00:00Z" }), run("IDLE"), jobEnded), true, "resumed and parked again");
    assert.equal(outdated(run("IDLE", { metrics }), run("IDLE"), jobEnded), true, "new metrics");
    assert.equal(outdated(run("COMPLETED"), run("IDLE"), jobEnded), true, "the process ended");
    assert.equal(outdated(undefined, run("IDLE"), jobEnded), true, "no longer in the bounded list");
    assert.equal(outdated(run("IDLE"), run("COMPLETED"), jobEnded), false, "a final history");
  }
});
