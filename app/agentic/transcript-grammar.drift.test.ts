// Drift-guard: the transcript grammar is DERIVED from its one owner, never re-forked here (#676, #620).
//
// nano-workforce used to carry a hand-rolled copy of the transcript-event grammar (marker/version, the
// ONE parser, the vocabulary, the derive fold), later a re-export barrel. Both are retired (#620): every
// consumer imports `@nanobpm/agentic/transcript` directly. This guard secures the *class* of failure ("a consumer hand-rolls the
// transcript grammar instead of importing it") structurally, by scanning the app-tier source: it fails
// if the local fork/barrel reappears, if a local module re-defines the envelope marker literal, or
// if a transcript consumer re-parses a stored chunk itself instead of folding through the one parser.
import { test } from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertEquals } from "#test-assert";
import { TRANSCRIPT_EVENT_MARKER } from "@nanobpm/agentic/transcript";

/** Every `.test.ts` file under app/agentic, recursively. */
function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(path));
    else if (entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

const AGENTIC_DIR = dirname(fileURLToPath(import.meta.url));

/** Every non-test `.ts` source file under app/agentic, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

test("the retired local transcript-events fork stays deleted and nothing imports it", () => {
  // The single source of truth is agentic; consumers import `@nanobpm/agentic/transcript` directly.
  assert(!existsSync(join(AGENTIC_DIR, "transcript-events.ts")), "app/agentic/transcript-events.ts must not reappear");
  const importers = [...sourceFiles(AGENTIC_DIR), ...testFiles(AGENTIC_DIR)].filter((path) =>
    /from\s+["'][./]+(?:\.\.\/)*transcript-events\.ts["']/.test(readFileSync(path, "utf8")),
  );
  assertEquals(importers, []);
});

test("no local module re-defines the transcript-event marker literal (no second grammar)", () => {
  // Consumers reference the marker via the imported `TRANSCRIPT_EVENT_MARKER` identifier; only a
  // second, forked grammar would embed the marker's string literal in nano-workforce source. Match
  // every quote form (double, single, backtick) so a re-fork can't bypass the guard by hardcoding the
  // marker in a different literal style. Expect ZERO owners — the literal lives in agentic now.
  const quotedMarkerForms = ['"', "'", "`"].map((q) => `${q}${TRANSCRIPT_EVENT_MARKER}${q}`);
  const owners = sourceFiles(AGENTIC_DIR).filter((path) => {
    const src = readFileSync(path, "utf8");
    return quotedMarkerForms.some((literal) => src.includes(literal));
  });
  assertEquals(owners, []);
});

test("no transcript consumer re-parses raw chunks — the log is folded only through the one parser", () => {
  // The cockpit + read projections must fold through the single parser (in agentic), never JSON.parse a
  // chunk themselves. Scan the transcript-facing consumers and assert none contains a raw JSON.parse.
  const consumers = sourceFiles(AGENTIC_DIR).filter((path) =>
    /transcript-(read|render|view|derive|fork)\.ts$/.test(path),
  );
  assert(consumers.length >= 3, "expected to scan several transcript consumers");
  for (const path of consumers) {
    const src = readFileSync(path, "utf8");
    assert(!src.includes("JSON.parse"), `${path} must derive through parseTranscriptEvent, not re-parse the log itself`);
  }
});
