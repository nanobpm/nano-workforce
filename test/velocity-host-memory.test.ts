// Issue #1824: Velocity → Capacity shows host memory per host from the canonical `getHostMemory` read —
// sampled concurrent worker RSS apart from host memory, pressure and swap; estimates, partial coverage,
// stale/offline hosts and gaps labelled; gaps never drawn as zero or bridged.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { hostMemorySummary, ingestHostMemorySamples } from "../app/hostMemory.ts";
import { bytes, hostMemoryUrl, mountHostMemory, renderHostMemory } from "../pages/velocity/host-memory.js";
import { hostMemoryDb } from "./hostMemoryDb.ts";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const JS = readFileSync(`${ROOT}pages/velocity/host-memory.js`, "utf8");
const NOW = Date.parse("2026-12-21T08:00:00.000Z");
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();

function sample(host: string, minAgo: number, over: Record<string, unknown> = {}) {
  return {
    version: 1,
    host,
    sampledAt: at(minAgo),
    source: "c8ctl-plugin-nano",
    totalBytes: 16 * 1024 ** 3,
    availableBytes: 4 * 1024 ** 3,
    workerTreeRssBytes: 6 * 1024 ** 3,
    workerCount: 3,
    missingWorkerCount: 0,
    swapUsedBytes: 1024 ** 3,
    swapInBytesPerSec: 0,
    swapOutBytesPerSec: 1024 ** 2,
    pressure: "warning",
    pressureSource: "linux-psi",
    ...over,
  };
}

function summary() {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  ingestHostMemorySamples(
    db,
    [sample("worker-1", 50, { workerTreeRssBytes: 8 * 1024 ** 3 }), sample("worker-1", 1, { missingWorkerCount: 1 }), sample("worker-2", 45, { pressure: null, pressureSource: null, swapInBytesPerSec: null })],
    NOW,
  );
  return hostMemorySummary(db, { since: "1h", nowMs: NOW });
}

test("the Velocity page mounts the host-memory App View after capacity", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("capacity") < ids.indexOf("host-memory"));
  assertEquals(PAGE.nodes.find((n: { id: string }) => n.id === "host-memory").props.embed, "./velocity/host-memory.html");
  assert(JS.includes('from "./chart.js"'), "uses the one shared chart module");
});

test("the card shows sampled worker RSS apart from host memory, pressure and swap", () => {
  const html = renderHostMemory(summary(), { width: 600 });
  const w1 = html.slice(html.indexOf('data-host="worker-1"'), html.indexOf('data-host="worker-2"'));
  assert(w1.includes("sampled worker RSS now (≈)"));
  assert(w1.includes("peak sampled worker RSS (≈) at 07:10 UTC"));
  assert(w1.includes("8 GiB"), "peak is the max sampled value, not a sum");
  assert(w1.includes("host available / total"));
  assert(w1.includes("4 GiB / 16 GiB"));
  assert(w1.includes("warning (linux-psi)"));
  assert(w1.includes("an estimate (shared pages"));
  assert(w1.includes("Partial coverage"));
  assert(/\d+ of \d+ interval\(s\) have no samples/.test(w1));
  assert(w1.includes("host-status-live"));
});

test("an offline host is marked, and missing metrics are shown as missing, not zero", () => {
  const html = renderHostMemory(summary(), { width: 600 });
  const w2 = html.slice(html.indexOf('data-host="worker-2"'));
  assert(w2.includes("host-status-offline"));
  assert(w2.includes("its figures are the last sample, not current"));
  assert(w2.includes("— / 1 MiB/s"), "unsupported swap-in reads as —");
  assertEquals(bytes(null), "—");
  assertEquals(bytes(0), "0 MiB");
});

test("gaps break the chart instead of being bridged", () => {
  const s = summary();
  const w1 = s.hosts[0];
  assert(w1);
  assertEquals(w1.series.filter((p) => p.samples > 0).length, 2);
  const html = renderHostMemory({ ...s, hosts: [w1] }, { width: 600 });
  // Two isolated samples far apart → separate polyline runs, never one line joining them.
  const firstChart = html.slice(html.indexOf("Sampled concurrent worker RSS"), html.indexOf("Host memory (GiB)"));
  assert(!/<polyline[^>]*points="[^"]*\s[^"]*"/.test(firstChart), "no polyline joins the two isolated samples");
});

test("empty state and URL", () => {
  assert(renderHostMemory({ since: "24h", hosts: [] }).includes("No host memory samples"));
  assertEquals(hostMemoryUrl("http://localhost/app/api/capacity/host-memory", { since: "7d", host: "w" }), "http://localhost/app/api/capacity/host-memory?since=7d&host=w");
});

test("mount fetches the canonical read and renders, then an error is shown on failure", async () => {
  const s = summary();
  const host = { innerHTML: "", clientWidth: 600 };
  const urls: string[] = [];
  const stop = mountHostMemory(host, {
    dataUrl: "http://localhost/app/api/capacity/host-memory",
    pollMs: 1_000_000,
    fetch: async (u: string) => {
      urls.push(u);
      return { ok: true, json: async () => s };
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert(host.innerHTML.includes('data-host="worker-1"'));
  assertEquals(urls, ["http://localhost/app/api/capacity/host-memory?since=24h"]);
  stop();
  const host2 = { innerHTML: "", clientWidth: 600 };
  const stop2 = mountHostMemory(host2, { dataUrl: "http://localhost/x", pollMs: 1_000_000, fetch: async () => ({ ok: false, status: 500 }) });
  await new Promise((r) => setTimeout(r, 10));
  assert(host2.innerHTML.includes("Could not load host memory: HTTP 500"));
  stop2();
});

test("each history chart carries a timestamped data table with explicit missing values", () => {
  const html = renderHostMemory(summary());
  assert(html.includes("<summary>Data table</summary>"));
  assert(html.includes('<th scope="col">Interval start (UTC)</th>'));
  assert(html.includes("<td>—</td>")); // gap intervals are explicit, never zero
});

test("re-rendering restores focus to the selector that had it", async () => {
  const s = summary();
  let focused: string | null = null;
  const sel = { dataset: { filter: "range" } };
  const host = {
    innerHTML: "",
    clientWidth: 600,
    ownerDocument: { activeElement: sel },
    contains: (el: unknown) => el === sel,
    querySelector: (q: string) => ({ focus: () => (focused = q) }),
  };
  const stop = mountHostMemory(host, { dataUrl: "http://localhost/x", pollMs: 1_000_000, fetch: async () => ({ ok: true, json: async () => s }) });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(focused, 'select[data-filter="range"]');
  stop();
});

test("the pressure history can wrap inside a narrow panel", () => {
  const html = renderHostMemory(summary());
  assert(/<p class="muted host-memory-pressure" style="overflow-wrap:anywhere;word-break:break-all">/.test(html));
});

test("re-rendering keeps opened data tables open and focus on their summary", async () => {
  let n = 0;
  const base = summary();
  const opened: string[] = [];
  let focused: string | null = null;
  const summaryEl = { tagName: "SUMMARY", parentElement: { dataset: { chart: "worker-1:1" } } };
  const host = {
    innerHTML: "",
    clientWidth: 600,
    ownerDocument: { activeElement: summaryEl },
    contains: (el: unknown) => el === summaryEl,
    querySelectorAll: (q: string) => (q === "details[data-chart]" ? [{ open: true, dataset: { chart: "worker-1:1" } }] : []),
    querySelector: (q: string) => {
      const m = /^details\[data-chart="(.+)"\]$/.exec(q);
      if (m) return { set open(v: boolean) { if (v) opened.push(m[1] ?? ""); }, querySelector: () => ({ focus: () => (focused = m[1] ?? null) }) };
      return null;
    },
  };
  const stop = mountHostMemory(host, { dataUrl: "http://localhost/x", pollMs: 1_000_000, fetch: async () => ({ ok: true, json: async () => ({ ...base, n: ++n }) }) });
  await new Promise((r) => setTimeout(r, 10));
  assert(host.innerHTML.includes('data-chart="worker-1:1"'));
  assertEquals(opened, ["worker-1:1"]);
  assertEquals(focused, "worker-1:1");
  stop();
});

test("unknown worker coverage is labelled distinctly, never shown as complete", () => {
  const db = hostMemoryDb(["worker-1"]);
  ingestHostMemorySamples(db, [sample("worker-1", 1, { missingWorkerCount: null })], NOW);
  const html = renderHostMemory(hostMemorySummary(db, { since: "1h", nowMs: NOW }), { width: 600 });
  assert(html.includes("Coverage unknown"));
  assert(!html.includes("Partial coverage"));
  assert(!renderHostMemory(summary(), { width: 600 }).includes("Coverage unknown"));
});
