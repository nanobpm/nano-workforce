// nano-workforce selectable themes (issue #840).
//
// Loaded by the urban page shell by convention (`pages/app.js`, nano-ide#578), after the
// page runtime. It stamps the chosen theme onto <html data-nwf-theme="…"> — which every
// rule in `pages/app.css` keys on — and mounts a small floating picker. The choice is
// persisted per browser in localStorage.
//
// THEMES is the single source of truth for the theme list: the picker options, the
// validation of a stored value, and the guard test (test/themes.test.ts, which checks every
// non-default theme has rules in app.css) all derive from it.

/** @type {ReadonlyArray<{ id: string, label: string, font?: string }>} */
export const THEMES = Object.freeze([
  { id: "classic", label: "Classic" },
  { id: "soft", label: "Soft", font: "Nunito:wght@400;600;700" },
  { id: "cartoon", label: "Cartoon", font: "Fredoka:wght@400;500;600;700" },
  { id: "slate", label: "Slate" },
]);

export const DEFAULT_THEME = "classic";
export const STORAGE_KEY = "nwf.theme";

/** A stored/requested value → a known theme id (anything unknown falls back to the default). */
export function resolveTheme(value) {
  return THEMES.some((t) => t.id === value) ? value : DEFAULT_THEME;
}

function readStored() {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null; // storage blocked (e.g. sandboxed iframe) → default
  }
}

function writeStored(id) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, id);
  } catch {
    /* storage blocked → the choice just lasts for this page view */
  }
}

function loadFont(doc, theme) {
  if (!theme.font || doc.getElementById(`nwf-font-${theme.id}`)) return;
  const link = doc.createElement("link");
  link.id = `nwf-font-${theme.id}`;
  link.rel = "stylesheet";
  link.href = `https://fonts.googleapis.com/css2?family=${theme.font}&display=swap`;
  doc.head.appendChild(link);
}

/** Apply a theme to the document (idempotent). */
export function applyTheme(doc, value) {
  const id = resolveTheme(value);
  doc.documentElement.dataset.nwfTheme = id;
  const theme = THEMES.find((t) => t.id === id);
  if (theme) loadFont(doc, theme);
  return id;
}

function mountPicker(doc) {
  if (doc.getElementById("nwf-theme-picker")) return;
  const wrap = doc.createElement("label");
  wrap.id = "nwf-theme-picker";
  wrap.className = "nwf-theme-picker";
  wrap.title = "Theme";
  const icon = doc.createElement("span");
  icon.textContent = "🎨";
  icon.setAttribute("aria-hidden", "true");
  const select = doc.createElement("select");
  select.setAttribute("aria-label", "Theme");
  for (const t of THEMES) {
    const opt = doc.createElement("option");
    opt.value = t.id;
    opt.textContent = t.label;
    select.appendChild(opt);
  }
  select.value = doc.documentElement.dataset.nwfTheme ?? DEFAULT_THEME;
  select.addEventListener("change", () => {
    writeStored(applyTheme(doc, select.value));
  });
  wrap.append(icon, select);
  doc.body.appendChild(wrap);
}


// ── Overview multi-select + "Dismiss selected" (issue #1151) ─────────────────────────────────────
// The pinned @nanobpm/urban dataGrid has no row-selection / bulk-action primitive (its renderer reads
// only tabs/rowActions/detail/…), so selection is layered on here as a progressive enhancement over the
// rendered grid. The status FILTER itself is the native dataGrid `tabs` primitive in
// pages/overview.page.json; "select all" therefore applies to the currently filtered (tab) rows.
//
// No parallel dismiss path: a row is selectable only when the grid already offers its per-row
// "Dismiss" button (the read model's `ack_open` via `showWhenField`), and "Dismiss selected" POSTs the
// selected keys to `acknowledge-bulk`, which iterates the SAME canonical per-row acknowledge helper.
//
// BULK_SECTIONS maps a section's title to its bulk `kind`; test/bulkDismiss.test.ts pins it to the
// overview page's grids and their per-row Dismiss doors so the two cannot drift.

/** @type {Readonly<Record<string, string>>} section title → acknowledge-bulk `kind` */
export const BULK_SECTIONS = Object.freeze({
  "Active PR convergences": "pr",
  "Active Epics": "epic",
  "Active Features": "feature",
  "Active Delivery Graphs": "deliveryGraph",
});

export const BULK_DISMISS_PATH = "app/api/actions/acknowledge-bulk";
export const DISMISS_LABEL = "Dismiss";

/** Drop selected keys that are no longer visible+dismissable (filtered away, dismissed, refreshed). */
export function pruneSelection(selected, visibleKeys) {
  const visible = new Set(visibleKeys);
  for (const k of [...selected]) if (!visible.has(k)) selected.delete(k);
  return selected;
}

/** "Select all" toggle over the currently visible dismissable keys: select all unless all are selected. */
export function toggleAll(selected, visibleKeys) {
  const allOn = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k));
  if (allOn) for (const k of visibleKeys) selected.delete(k);
  else for (const k of visibleKeys) selected.add(k);
  return selected;
}

/** The acknowledge-bulk request body for a section's selection. */
export function bulkRequest(kind, selected) {
  return { kind, keys: [...selected] };
}

/** A grid row's dismissable key: its identity subtitle text, iff the row offers the per-row Dismiss. */
function rowKey(tr) {
  const dismiss = [...tr.querySelectorAll("button")].some((b) => b.textContent === DISMISS_LABEL);
  if (!dismiss) return null;
  const sub = tr.querySelector(".pc-cell-sub");
  const key = sub ? sub.textContent.trim() : "";
  return key === "" ? null : key;
}

/** @type {Map<string, Set<string>>} section title → selected keys (survives the grid's refresh poll). */
const SELECTIONS = new Map();

function enhanceSection(doc, section, title, kind) {
  const selected = SELECTIONS.get(title) ?? new Set();
  SELECTIONS.set(title, selected);
  const body = section.querySelector(".pc-card-body") ?? section;
  const tbody = body.querySelector("table.pc-grid > tbody");
  if (!tbody) return;
  const rows = [...tbody.children].filter((tr) => tr.tagName === "TR");
  const visible = [];
  for (const tr of rows) {
    const key = rowKey(tr);
    if (!key) continue;
    visible.push(key);
    let box = tr.querySelector("input.nwf-select");
    if (!box) {
      box = doc.createElement("input");
      box.type = "checkbox";
      box.className = "nwf-select";
      box.setAttribute("aria-label", `Select ${key}`);
      box.addEventListener("click", (ev) => ev.stopPropagation());
      box.addEventListener("change", () => {
        if (box.checked) selected.add(key);
        else selected.delete(key);
        sync();
      });
      const cell = tr.querySelector("td");
      if (cell) cell.prepend(box);
    }
    box.checked = selected.has(key);
  }
  pruneSelection(selected, visible);

  let bar = body.querySelector(".nwf-bulkbar");
  if (!bar) {
    bar = doc.createElement("div");
    bar.className = "nwf-bulkbar";
    const all = doc.createElement("label");
    const allBox = doc.createElement("input");
    allBox.type = "checkbox";
    allBox.className = "nwf-select-all";
    all.append(allBox, " Select all finished");
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "pc-btn pc-btn-sm nwf-bulk-dismiss";
    const msg = doc.createElement("span");
    msg.className = "nwf-bulk-msg";
    bar.append(all, btn, msg);
    const table = body.querySelector("table.pc-grid");
    if (table) table.before(bar);
    else body.prepend(bar);
    allBox.addEventListener("change", () => {
      const live = bar._nwf.live;
      toggleAll(selected, live.currentVisible());
      live.refreshBoxes();
      live.sync();
    });
    // Two-step in-page confirm: native confirm() is a no-op in the console's sandboxed iframe (#276).
    // `armed` holds the selection signature that was confirmed, so an observer-only re-sync keeps
    // it while any selection change disarms it; `pending` alone gates the button during a request.
    btn.addEventListener("click", async () => {
      const st = bar._nwf;
      if (selected.size === 0 || st.pending) return;
      if (st.armed !== selectionSig(selected)) {
        st.armed = selectionSig(selected);
        st.live.sync();
        return;
      }
      st.armed = null;
      st.pending = true;
      btn.disabled = true;
      msg.textContent = "";
      // Snapshot what is sent: rows selected while the request is in flight must survive it.
      const submitted = [...selected];
      try {
        const url = new URL(BULK_DISMISS_PATH, new URL(".", import.meta.url));
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(bulkRequest(kind, submitted)),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok || out.ok === false) msg.textContent = out.error || out.message || `HTTP ${r.status}`;
        for (const res of out.results ?? []) if (res.ok) selected.delete(res.key);
        if (r.ok && out.ok !== false) for (const k of submitted) selected.delete(k);
        doc.dispatchEvent(new CustomEvent("pc:refresh"));
      } catch (e) {
        msg.textContent = String(e?.message ?? e);
      } finally {
        bar._nwf.pending = false;
        bar._nwf.live.refreshBoxes();
        bar._nwf.live.sync();
      }
    });
    bar._nwf = { allBox, btn, armed: null, pending: false, live: null };
  }
  // Re-bound on every pass: the grid re-renders its tbody, so the bar's once-wired handlers must
  // always reach the CURRENT rows, never the tbody captured on the first pass.
  bar._nwf.live = { currentVisible, refreshBoxes, sync };
  function currentVisible() {
    return [...tbody.querySelectorAll("tr")].map(rowKey).filter((k) => k != null);
  }
  function refreshBoxes() {
    for (const tr of tbody.querySelectorAll("tr")) {
      const key = rowKey(tr);
      const box = tr.querySelector("input.nwf-select");
      if (key && box) box.checked = selected.has(key);
    }
  }
  function sync() {
    const vis = currentVisible();
    const st = bar._nwf;
    bar.hidden = vis.length === 0;
    st.allBox.checked = vis.length > 0 && vis.every((k) => selected.has(k));
    if (st.armed !== null && st.armed !== selectionSig(selected)) st.armed = null;
    const label =
      st.armed !== null ? `Confirm: dismiss ${selected.size}?` : `Dismiss selected (${selected.size})`;
    // Only write when changed: a textContent write is a childList mutation that re-runs the observer.
    if (st.btn.textContent !== label) st.btn.textContent = label;
    st.btn.disabled = st.pending || selected.size === 0;
  }
  sync();
}

export function selectionSig(selected) {
  return [...selected].sort().join("\n");
}

export function enhanceAll(doc) {
  for (const section of doc.querySelectorAll("section.pc-card")) {
    const titleEl = section.querySelector(".pc-collapse-title") ?? section.querySelector("h2");
    const title = titleEl ? titleEl.textContent.trim() : "";
    const kind = Object.hasOwn(BULK_SECTIONS, title) ? BULK_SECTIONS[title] : null;
    if (kind) enhanceSection(doc, section, title, kind);
  }
}

function mountBulkSelect(doc) {
  let queued = false;
  const run = () => {
    queued = false;
    observer.disconnect();
    try {
      enhanceAll(doc);
    } finally {
      observer.observe(doc.body, { childList: true, subtree: true });
    }
  };
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(run);
  });
  run();
}

// ── Running version in the top bar (issue #1719) ─────────────────────────────────────────────────
// The pinned @nanobpm/urban nav renders only table-count badges, not a text value, so the version
// is layered on here (pages/app.js runs on EVERY page) next to the nav title. Its ONE source is
// GET /app/api/version (operations/getVersion.ts → app/version.ts `buildVersionInfo`, the same data
// `nwf version` reads) — nothing here derives a version on its own. Fetched once per page load; a
// failed/guarded fetch simply shows nothing. No GitHub call is made.

export const VERSION_PATH = "app/api/version";
export const RELEASES_URL = "https://github.com/nanobpm/nano-workforce/releases";

/** The release tag of a /version payload: the baked `gitTag`, else `v<version>`; null if unknown. */
export function versionTag(info) {
  if (!info || typeof info !== "object") return null;
  if (typeof info.gitTag === "string" && info.gitTag.trim()) return info.gitTag.trim();
  if (typeof info.version === "string" && info.version.trim()) {
    const v = info.version.trim();
    return v.startsWith("v") ? v : `v${v}`;
  }
  return null;
}

/** The GitHub release page for the running version (null when the version is unknown). */
export function releaseUrl(info) {
  const tag = versionTag(info);
  return tag ? `${RELEASES_URL}/tag/${encodeURIComponent(tag)}` : null;
}

/** Tooltip detail: short git SHA, build time and process start time (whichever are known). */
export function versionTooltip(info) {
  const parts = [];
  const tag = versionTag(info);
  if (tag) parts.push(`nano-workforce ${tag}`);
  if (typeof info?.gitSha === "string" && info.gitSha) parts.push(`commit ${info.gitSha.slice(0, 7)}`);
  if (typeof info?.builtAt === "string" && info.builtAt) parts.push(`built ${info.builtAt}`);
  if (typeof info?.startedAt === "string" && info.startedAt) parts.push(`started ${info.startedAt}`);
  return parts.join("\n");
}

/** Render (idempotently) the version link into the document; returns the element or null. */
export function renderVersion(doc, info) {
  const tag = versionTag(info);
  if (!tag) return null;
  let a = doc.getElementById("nwf-version");
  if (!a) {
    a = doc.createElement("a");
    a.id = "nwf-version";
    a.className = "nwf-version";
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    const title = doc.querySelector(".pc-nav-title");
    if (title) title.after(a);
    else {
      a.classList.add("nwf-version-floating");
      doc.body.appendChild(a);
    }
  }
  a.textContent = tag;
  a.href = releaseUrl(info);
  a.title = versionTooltip(info);
  return a;
}

/**
 * Keep the version link placed for the life of the page. Urban replaces the page nodes (nav
 * included) on every hash navigation, dropping the link, so the observer never disconnects: on
 * each mutation it re-renders from the CACHED payload (no refetch) when the link is missing or
 * not yet next to the nav title. Re-rendering is a no-op once placed, so it cannot loop.
 * Without a nav title after a grace period, it floats instead (and moves to the nav once one appears).
 */
export function mountVersionObserver(doc, info, graceMs = 3000) {
  let graceOver = false;
  const sync = () => {
    const a = doc.getElementById("nwf-version");
    const title = doc.querySelector(".pc-nav-title");
    if (title) {
      if (!a || a.previousElementSibling !== title) {
        a?.remove();
        renderVersion(doc, info);
      }
    } else if (!a && graceOver) renderVersion(doc, info);
  };
  const obs = new MutationObserver(sync);
  obs.observe(doc.body, { childList: true, subtree: true });
  sync();
  setTimeout(() => {
    graceOver = true;
    sync();
  }, graceMs);
  return obs;
}

async function mountVersion(doc) {
  try {
    const r = await fetch(new URL(VERSION_PATH, new URL(".", import.meta.url)));
    if (!r.ok) return;
    const info = await r.json();
    mountVersionObserver(doc, info);
  } catch {
    /* version is best-effort: never break the page */
  }
}

if (typeof document !== "undefined") {
  applyTheme(document, readStored());
  mountPicker(document);
  mountBulkSelect(document);
  mountVersion(document);
}
