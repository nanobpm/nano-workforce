// #1556 — the DEPLOYED cockpit (pages/cockpit/mount.js) renders agent history through the generated
// browser ESM of agent-history-view.ts + -render.ts + toolResources.ts. This drives that generated
// path on a real (linkedom) DOM so per-command compute and the session totals are proven to reach
// the shipped UI, and guards mount.js against reintroducing a hand-twin that omits them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { renderAgentHistory } from "../../../pages/cockpit/generated/agent-history-render.js";
import { agentHistoryView } from "../../../pages/cockpit/generated/agent-history-view.js";

test("generated browser modules render command compute and the session compute summary", () => {
  const { document } = parseHTML("<!doctype html><html><body><div id=h></div></body></html>");
  const host = document.getElementById("h");
  const view = agentHistoryView({
    agentInstanceKey: "ai-b",
    page: { totalItems: 1 },
    items: [
      {
        historyItemKey: "k",
        agentInstanceKey: "ai-b",
        loopIteration: 1,
        role: "TOOL_RESULT",
        commitStatus: "COMMITTED",
        toolCalls: [{ toolCallId: "c", toolName: "Bash", arguments: {} }],
        content: [
          { contentType: "TEXT", text: "out" },
          { contentType: "OBJECT", object: { kind: "nano.toolResources.v1", wallUs: 2_000_000, userUs: 1_500_000, systemUs: 500_000, maxRssBytes: 1024 } },
        ],
      },
    ],
  });
  renderAgentHistory(host, document, view);
  assert.equal(
    host.querySelector('[data-summary="agent-turn-compute"]')?.textContent,
    "2.00s \u00b7 2.00s CPU \u00b7 max RSS 1.0 KiB \u00b7 1.00 cores",
  );
  assert.match(host.querySelector('[data-summary="agent-instance-compute"]')?.textContent ?? "", /1\/1 commands measured/);
});

test("mount.js renders agent history from the generated modules, not a hand-twin", () => {
  const src = readFileSync(new URL("../../../pages/cockpit/mount.js", import.meta.url), "utf8");
  assert.match(src, /from "\.\/generated\/agent-history-render\.js"/);
  assert.match(src, /from "\.\/generated\/agent-history-view\.js"/);
  assert.doesNotMatch(src, /function (agentHistoryView|agentSessionsView|renderAgentHistory|renderAgentSessions)\b/);
});
