// Areas and edit-anywhere files in the merge-protocol descriptor (issue #1293).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { _clearMergeProtocolCache, loadMergeProtocolChecked, mergeProtocolWarnings, parseMergeProtocol } from "./mergeProtocol.ts";
import { DEFAULT_OVERLAP_IGNORE, overlapUnitOf, parseAreas } from "./overlapPolicy.ts";
import { type OverlapCandidate, planOverlaps } from "./prOverlap.ts";

const A: OverlapCandidate = { prKey: "o/r#1", status: "converging", createdAt: "2026-01-01T00:00:00Z" };
const B: OverlapCandidate = { prKey: "o/r#2", status: "converging", createdAt: "2026-01-02T00:00:00Z" };

const descriptor = {
  areas: {
    "commands/plugins": ["src/commands/plugins/**", "src/commands/helpers/plugin-*.ts"],
    "framework/registry": ["src/framework/command-registry.ts", "src/framework/registry/**"],
  },
  editAnywhere: ["src/registry/allowlist*.json", "docs/generated/**"],
};
const units = parseMergeProtocol(descriptor).overlap;
const plan = (a: string[], b: string[]) =>
  planOverlaps(B, [A], new Map([[A.prKey, a], [B.prKey, b]]), new Set(), () => false, { ignore: DEFAULT_OVERLAP_IGNORE, units });

test("two different files in one area serialise as that area", () => {
  const out = plan(["src/commands/plugins/install.ts"], ["src/commands/helpers/plugin-load.ts"]);
  assertEquals(out, [
    { prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["area:commands/plugins"] },
    { prKey: A.prKey, other: B.prKey, relation: "leads", files: ["area:commands/plugins"] },
  ]);
});

test("files in different areas do not overlap", () => {
  assertEquals(plan(["src/commands/plugins/install.ts"], ["src/framework/registry/x.ts"]), []);
});

test("an edit-anywhere file never creates an overlap edge", () => {
  assertEquals(plan(["src/registry/allowlist-a.json"], ["src/registry/allowlist-a.json"]), []);
});

test("a file in no area falls back to file overlap", () => {
  assertEquals(plan(["src/client.ts"], ["src/other.ts"]), []);
  assertEquals(plan(["src/client.ts"], ["src/client.ts"])[0].files, ["src/client.ts"]);
});

test("without a descriptor, units are files (unchanged behaviour)", () => {
  assertEquals(parseMergeProtocol({}).overlap, undefined);
  assertEquals(overlapUnitOf("src/commands/plugins/a.ts", {}), "src/commands/plugins/a.ts");
});

test("invalid globs are ignored with a warning", () => {
  const out = parseAreas({ areas: { a: ["src/a/**", "/abs/**", "src/{x,y}.ts", 3], b: "nope" }, editAnywhere: ["", "docs/**", "../x"] });
  assertEquals(out.areas, { a: ["src/a/**"] });
  assertEquals(out.editAnywhere, ["docs/**"]);
  assertEquals(out.warnings?.length, 6);
});

test("descriptor warnings are surfaced per repo for /status (nwf status)", async () => {
  _clearMergeProtocolCache();
  const json = JSON.stringify({ editAnywhere: ["docs/[ab].md"] });
  await loadMergeProtocolChecked("o/warn", "t", async (_r, path) => (path === ".github/merge-protocol.json" ? json : null));
  assertEquals(mergeProtocolWarnings("o/warn").length, 1);
  assertEquals(mergeProtocolWarnings("o/other"), []);
  _clearMergeProtocolCache();
});
