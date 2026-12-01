// #1151 — drives the REAL overview bulk-select enhancement (pages/app.js `enhanceAll`) over a linkedom
// DOM: two-step confirm, submission body, partial results, mid-request selection, re-sync + tbody swap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { enhanceAll } from "../pages/app.js";

function rowHtml(key: string, dismissable = true): string {
  return `<tr><td><span class="pc-cell-sub">${key}</span></td><td>${dismissable ? "<button>Dismiss</button>" : ""}</td></tr>`;
}
function page(title: string, rows: string) {
  const { document } = parseHTML(
    `<!doctype html><html><body><section class="pc-card"><h2>${title}</h2><div class="pc-card-body"><table class="pc-grid"><tbody>${rows}</tbody></table></div></section></body></html>`,
  );
  return document;
}
const q = (doc: Document, sel: string) => {
  const el = doc.querySelector(sel);
  assert.ok(el, `missing ${sel}`);
  return el;
};
const box = (doc: Document, key: string) => {
  const el = doc.querySelector(`input[aria-label="Select ${key}"]`);
  assert.ok(el instanceof Object, `no checkbox for ${key}`);
  return el as HTMLInputElement;
};
function check(doc: Document, key: string) {
  const b = box(doc, key);
  b.checked = true;
  b.dispatchEvent(new doc.defaultView!.Event("change"));
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("#1151 DOM: confirm, submit snapshot, partial results, and mid-request selection", async () => {
  const doc = page("Active Epics", rowHtml("e1") + rowHtml("e2") + rowHtml("e3") + rowHtml("e4", false));
  enhanceAll(doc);
  assert.equal(doc.querySelector('input[aria-label="Select e4"]'), null, "non-dismissable row is not selectable");
  const btn = q(doc, ".nwf-bulk-dismiss") as HTMLButtonElement;
  assert.equal(btn.disabled, true);
  check(doc, "e1");
  check(doc, "e2");
  assert.equal(btn.textContent, "Dismiss selected (2)");

  const calls: { body: string }[] = [];
  let release!: (r: Response) => void;
  const orig = globalThis.fetch;
  const origCE = globalThis.CustomEvent;
  // The enhancement dispatches the grid's `pc:refresh` with the global CustomEvent; use linkedom's.
  Reflect.set(globalThis, "CustomEvent", Reflect.get(doc.defaultView!, "CustomEvent"));
  let refreshed = 0;
  doc.addEventListener("pc:refresh", () => refreshed++);
  globalThis.fetch = async (_u, init) => {
    calls.push({ body: String(init?.body) });
    return await new Promise<Response>((r) => {
      release = r;
    });
  };
  try {
    btn.click();
    assert.equal(calls.length, 0, "first click only arms");
    assert.equal(btn.textContent, "Confirm: dismiss 2?");
    enhanceAll(doc); // observer re-sync keeps the confirmation armed
    assert.equal(btn.textContent, "Confirm: dismiss 2?");
    btn.click();
    await tick();
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].body), { kind: "epic", keys: ["e1", "e2"] });
    assert.equal(btn.disabled, true, "pending request disables the button");
    check(doc, "e3"); // selected while in flight
    release(
      new Response(JSON.stringify({ ok: false, error: "partial", results: [{ key: "e1", ok: true }, { key: "e2", ok: false }] }), {
        status: 200,
      }),
    );
    await tick();
    await tick();
    assert.equal(q(doc, ".nwf-bulk-msg").textContent, "partial");
    assert.equal(box(doc, "e1").checked, false, "succeeded key cleared");
    assert.equal(box(doc, "e2").checked, true, "failed key stays selected");
    assert.equal(box(doc, "e3").checked, true, "mid-request selection survives");
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, "Dismiss selected (2)");
    assert.equal(refreshed, 1, "grid refresh requested after the bulk call");
  } finally {
    globalThis.fetch = orig;
    Reflect.set(globalThis, "CustomEvent", origCE);
  }
});

test("#1151 DOM: handlers reach a replaced tbody and the bar hides when nothing is dismissable", () => {
  const doc = page("Active Features", rowHtml("f1") + rowHtml("f2"));
  enhanceAll(doc);
  const tbody = q(doc, "tbody");
  tbody.innerHTML = rowHtml("f2") + rowHtml("f3"); // grid refresh: f1 gone, f3 new
  enhanceAll(doc);
  const all = q(doc, ".nwf-select-all") as HTMLInputElement;
  all.checked = true;
  all.dispatchEvent(new doc.defaultView!.Event("change"));
  assert.equal(box(doc, "f2").checked, true);
  assert.equal(box(doc, "f3").checked, true);
  assert.equal(q(doc, ".nwf-bulk-dismiss").textContent, "Dismiss selected (2)");
  tbody.innerHTML = rowHtml("f9", false);
  enhanceAll(doc);
  assert.equal((q(doc, ".nwf-bulkbar") as HTMLElement).hidden, true);
  assert.equal(q(doc, ".nwf-bulk-dismiss").textContent, "Dismiss selected (0)");
});
