// #1719 — the running version shown in the top bar (pages/app.js), derived ONLY from the
// GET /app/api/version payload (app/version.ts `buildVersionInfo`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import {
  RELEASES_URL,
  VERSION_PATH,
  mountVersionObserver,
  releaseUrl, renderVersion, versionTag, versionTooltip } from "../pages/app.js";

const info = {
  version: "0.310.0",
  gitTag: "v0.310.0",
  gitSha: "0123456789abcdef0123456789abcdef01234567",
  builtAt: "2026-12-01T00:00:00.000Z",
  startedAt: "2026-12-02T00:00:00.000Z",
};

test("#1719: tag prefers the baked gitTag, falls back to v<version>, null when unknown", () => {
  assert.equal(versionTag(info), "v0.310.0");
  assert.equal(versionTag({ version: "0.311.0", gitTag: null }), "v0.311.0");
  assert.equal(versionTag({ version: null, gitTag: null }), null);
  assert.equal(versionTag(null), null);
});

test("#1719: links to the GitHub release page of the running tag", () => {
  assert.equal(releaseUrl(info), `${RELEASES_URL}/tag/v0.310.0`);
  assert.equal(releaseUrl({}), null);
});

test("#1719: tooltip carries short SHA, build and start time", () => {
  const t = versionTooltip(info);
  assert.match(t, /commit 0123456\b/);
  assert.match(t, /built 2026-12-01/);
  assert.match(t, /started 2026-12-02/);
});

test("#1719: renders next to the nav title, idempotently", () => {
  const { document } = parseHTML(
    `<!doctype html><html><body><nav><span class="pc-nav-title">Nano Workforce</span><div class="pc-nav-items"></div></nav></body></html>`,
  );
  const a = renderVersion(document, info);
  assert.ok(a);
  assert.equal(document.querySelector(".pc-nav-title")?.nextElementSibling?.id, "nwf-version");
  assert.equal(a.textContent, "v0.310.0");
  assert.equal(a.getAttribute("href"), `${RELEASES_URL}/tag/v0.310.0`);
  renderVersion(document, { ...info, gitTag: "v0.311.0" });
  assert.equal(document.querySelectorAll("#nwf-version").length, 1);
  assert.equal(document.getElementById("nwf-version")?.textContent, "v0.311.0");
});

test("#1719: without a nav title it floats; without a version it renders nothing", () => {
  const { document } = parseHTML(`<!doctype html><html><body></body></html>`);
  assert.equal(renderVersion(document, {}), null);
  const a = renderVersion(document, info);
  assert.ok(a?.classList.contains("nwf-version-floating"));
});

test("#1719: the one version source is the getVersion operation's route", () => {
  const openapi = readFileSync("openapi.yaml", "utf8");
  assert.ok(openapi.includes("/version"), "openapi routes /version");
  assert.equal(VERSION_PATH, "app/api/version");
  assert.ok(readFileSync("pages/app.css", "utf8").includes(".nwf-version"));
});

test("#1719: re-inserts the link from the cached payload after Urban replaces the nav on navigation", async () => {
  const w = parseHTML(
    `<!doctype html><html><body><div id="root"><nav><span class="pc-nav-title">Nano Workforce</span></nav></div></body></html>`,
  );
  const saved = globalThis.MutationObserver;
  globalThis.MutationObserver = w.MutationObserver;
  try {
    const obs = mountVersionObserver(w.document, info, 0);
    assert.ok(w.document.getElementById("nwf-version"));
    // Simulate hash navigation: Urban replaces the page nodes, dropping the link.
    const root = w.document.getElementById("root");
    root.innerHTML = `<nav><span class="pc-nav-title">Nano Workforce</span></nav>`;
    await new Promise((r) => setTimeout(r, 20));
    const a = w.document.getElementById("nwf-version");
    assert.ok(a, "link re-inserted after navigation");
    assert.equal(a.previousElementSibling?.className, "pc-nav-title");
    assert.equal(w.document.querySelectorAll("#nwf-version").length, 1);
    obs.disconnect();
  } finally {
    globalThis.MutationObserver = saved;
  }
});
