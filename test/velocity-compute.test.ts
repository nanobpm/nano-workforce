// Issue #1558: the Velocity tab carries a compute section — cohorts with explicit denominators, a
// per-delivery list and a delivery panel — rendered from the ONE canonical attribution read.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { computeDeliveriesReport, computeDeliveryReport } from "../app/computeAttribution.ts";
import { coverageText, cpuText, mountCompute, renderComputeDeliveries, renderComputeDelivery } from "../pages/velocity/compute.js";
import { computeDb } from "./computeDb.ts";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));

function seeded() {
  const db = computeDb();
  db.run("INSERT INTO delivery_units (unit_id, kind, repo, process_key, delivery_status) VALUES ('feature:o/r#1', 'feature', 'o/r', 'P1', 'running')");
  const ins = (key: string, kind: string, state: string, cpu: number | null) =>
    db.run(
      `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, process_instance_key, root_process_instance_key,
         process_definition_id, element_id, commit_status, command_family, command_kind, measurement_state, cpu_us, collected_at, updated_at)
       VALUES ('A1', ?, 'L1', 'P1', 'P1', 'implement-cell', 'implement', 'COMMITTED', 'npm', ?, ?, ?, 'x', 'x')`,
      [key, kind, state, cpu],
    );
  ins("H1", "test", "measured", 2_500_000);
  ins("H2", "build", "absent", null);
  return db;
}

test("the Velocity tab adds the compute App View after the GitHub quota", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("github-quota") < ids.indexOf("compute"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "compute");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/compute.html");
});

test("unknown is not zero, and coverage is stated", () => {
  assertEquals(cpuText(null), "unknown");
  assertEquals(cpuText(0), "0 ms");
  assertEquals(coverageText({ executions: 2, measured: 1, unmeasured: { absent: 1, unknown_version: 0, malformed: 0 } }), "1 of 2 measured (1 unmeasured)");
});

test("the list and the delivery panel render the canonical reads", () => {
  const db = seeded();
  const list = renderComputeDeliveries(computeDeliveriesReport(db, { since: "7d", nowMs: Date.now() }), "feature:o/r#1");
  assert(list.includes('data-delivery="feature:o/r#1"'));
  assert(list.includes("CPU per merged PR"));
  assert(list.includes("in flight"));
  const r = computeDeliveryReport(db, "feature:o/r#1");
  assert(r);
  const panel = renderComputeDelivery(r);
  for (const h of ["CPU by stage", "CPU by command purpose", "Attempt status", "Most expensive commands"]) assert(panel.includes(h), h);
  assert(panel.includes("2.5 s"));
  assert(panel.includes("1 activation(s)"));
  // The unmeasured `build` purpose is unknown, not 0.
  assert(/<td>build<\/td><td>unknown<\/td>/.test(panel));
});

test("mountCompute loads the list, then the selected delivery's panel on click", async () => {
  const listeners: Record<string, (ev: unknown) => void> = {};
  const host = { innerHTML: "", addEventListener: (t: string, f: (ev: unknown) => void) => { listeners[t] = f; } };
  const db = seeded();
  const urls: string[] = [];
  const fetchFn = async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    const body = u.pathname.endsWith("/delivery") ? computeDeliveryReport(db, u.searchParams.get("id") ?? "") : computeDeliveriesReport(db, { since: "7d", nowMs: Date.now() });
    return { ok: true, status: 200, json: async () => body };
  };
  const stop = mountCompute(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://localhost/app/api/compute/deliveries" });
  try {
    await new Promise((r) => setTimeout(r, 5));
    assert(host.innerHTML.includes("Deliveries"));
    listeners.click({ target: { dataset: { delivery: "feature:o/r#1" } } });
    await new Promise((r) => setTimeout(r, 5));
    assert(host.innerHTML.includes("CPU by stage"));
    assert(urls.some((u) => u.startsWith("http://localhost/app/api/compute/delivery?id=")));
  } finally {
    stop();
  }
});

test("mountCompute restores keyboard focus to the focused control across a re-render", async () => {
  const listeners: Record<string, (ev: unknown) => void> = {};
  let focusedSelector = "";
  const active = { dataset: { filter: "range" } };
  const doc = { activeElement: active };
  const host = {
    innerHTML: "",
    ownerDocument: doc,
    contains: (el: unknown) => el === active,
    querySelector: (sel: string) => ({ focus: () => { focusedSelector = sel; } }),
    addEventListener: (t: string, f: (ev: unknown) => void) => { listeners[t] = f; },
  };
  const db = seeded();
  const fetchFn = async (url: string) => {
    const since = new URL(url).searchParams.get("since") === "30d" ? "30d" : "7d";
    return { ok: true, status: 200, json: async () => computeDeliveriesReport(db, { since, nowMs: Date.now() }) };
  };
  const stop = mountCompute(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://localhost/app/api/compute/deliveries" });
  try {
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(focusedSelector, '[data-filter="range"]');
    active.dataset = { delivery: 'feature:o/r#1' } as never;
    listeners.change({ target: { dataset: { filter: "range" }, value: "30d" } });
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(focusedSelector, '[data-delivery="feature:o/r#1"]');
  } finally {
    stop();
  }
});
