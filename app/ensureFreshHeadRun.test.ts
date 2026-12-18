// PR #1480 review: the draft toggle must never adopt a draft it did not create (`gh pr ready --undo`
// exits 0 on an already-draft PR), and the draft-transition count must read `filteredCount` (a PR
// timeline's `totalCount` ignores `itemTypes`).
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { ensureFreshHeadRun, fetchDraftTransitionCount, parseDraftTransitionCount } from "./github.ts";

async function withFakeGh(isDraft: boolean, run: (log: () => string[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "gh version 2.60.0 (2026-01-01)"; exit 0; fi',
    `echo "$*" >> '${logFile}'`,
    `if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '{"isDraft":${isDraft}}'; exit 0; fi`,
    "exit 0",
  ].join("\n");
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
  const prevPath = process.env.PATH;
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    await run(() => readFileSync(logFile, "utf8").split("\n").filter((l) => l !== ""));
  } finally {
    process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
}

test("ensureFreshHeadRun toggle: a PR already draft at convert time is held, never converted or un-drafted", async () => {
  await withFakeGh(true, async (log) => {
    let owned = false;
    const res = await ensureFreshHeadRun("acme/widgets", 7, "toggle", async () => {
      owned = true;
    });
    assertEquals(res, "held");
    assertEquals(owned, false);
    assertEquals(log().filter((l) => l.startsWith("pr ready")), []);
  });
});

test("ensureFreshHeadRun toggle: an unproven convert (stale snapshot) records no ownership and is not marked ready", async () => {
  await withFakeGh(false, async (log) => {
    let owned = false;
    const res = await ensureFreshHeadRun(
      "acme/widgets",
      7,
      "toggle",
      async () => {
        owned = true;
      },
      async () => false,
    );
    assertEquals(res, "held");
    assertEquals(owned, false);
    assertEquals(log().filter((l) => l.startsWith("pr ready")), ["pr ready 7 --repo acme/widgets --undo"]);
  });
});

test("ensureFreshHeadRun toggle: a proven convert records ownership and marks ready", async () => {
  await withFakeGh(false, async (log) => {
    let owned = false;
    const res = await ensureFreshHeadRun(
      "acme/widgets",
      7,
      "toggle",
      async () => {
        owned = true;
      },
      async () => true,
    );
    assertEquals(res, true);
    assertEquals(owned, true);
    assertEquals(log().filter((l) => l.startsWith("pr ready")), ["pr ready 7 --repo acme/widgets --undo", "pr ready 7 --repo acme/widgets"]);
  });
});

test("parseDraftTransitionCount reads filteredCount, not the itemTypes-blind totalCount", () => {
  const raw = { data: { repository: { pullRequest: { timelineItems: { totalCount: 42, filteredCount: 2 } } } } };
  assertEquals(parseDraftTransitionCount(raw), 2);
  assertEquals(parseDraftTransitionCount({ data: { repository: { pullRequest: { timelineItems: { totalCount: 42 } } } } }), null);
  assertEquals(parseDraftTransitionCount({ errors: [{}], data: null }), null);
});

test("fetchDraftTransitionCount requests and reads filteredCount through the production transport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-count-"));
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "gh version 2.60.0 (2026-01-01)"; exit 0; fi',
    'case "$*" in *filteredCount*) echo \'{"data":{"repository":{"pullRequest":{"timelineItems":{"filteredCount":3}}}}}\' ;;',
    '  *) echo \'{"data":{"repository":{"pullRequest":{"timelineItems":{"totalCount":42}}}}}\' ;; esac',
  ].join("\n");
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
  const prevPath = process.env.PATH;
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    assertEquals(await fetchDraftTransitionCount("acme/widgets", 7, ""), 3);
  } finally {
    process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
});
