// #755 — the app neither reads nor writes the `agentic_transcript_*` tables, and the transcript-URL
// scheme is gone. Migration 315 dropped the tables (#2087), so any use of them would fail at runtime.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PRODUCT = ["app", "actions", "lib", "operations", "workers", "pages", "resources", "main.ts", "openapi.yaml", "nano.app.json"];
const RETIRED = /TranscriptStore|transcriptUrl|transcriptsUrl|agentic\/transcripts|(?:FROM|INTO|UPDATE|TABLE|EXISTS|JOIN)\s+agentic_transcript/i;

function* files(path: string): Generator<string> {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isFile()) {
    if (/\.(ts|js|json|ya?ml|bpmn|md|html)$/.test(path) && !/\.test\.ts$/.test(path)) yield path;
    return;
  }
  for (const entry of readdirSync(path)) yield* files(join(path, entry));
}

test("#755: no product code uses the transcript tables or the transcript-URL scheme", () => {
  const scanned = PRODUCT.flatMap((p) => [...files(join(ROOT, p))]);
  assertEquals(scanned.length > 100, true, "the scan covers the product sources");
  const hits = scanned.flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) => (RETIRED.test(line) ? [`${file.slice(ROOT.length)}:${i + 1}: ${line.trim()}`] : [])),
  );
  assertEquals(hits, []);
});
