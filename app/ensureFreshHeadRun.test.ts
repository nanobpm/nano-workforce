// PR #1480 review: the draft toggle must never adopt a draft it did not create (`gh pr ready --undo`
// exits 0 on an already-draft PR), and the draft-transition count must read `filteredCount` (a PR
// timeline's `totalCount` ignores `itemTypes`).
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { ensureFreshHeadRun, fetchDraftTransitionCount, parseDraftTransitionCount } from "./github.ts";

async function withFakeGh(
  isDraft: boolean,
  run: (log: () => string[]) => Promise<void>,
  fail: { view?: boolean; undo?: boolean; draftAfterUndo?: boolean; undoNoop?: boolean } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "gh version 2.60.0 (2026-01-01)"; exit 0; fi',
    `echo "$*" >> '${logFile}'`,
    ...(fail.view ? ['if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo boom >&2; exit 1; fi'] : []),
    `if [ "$1" = "pr" ] && [ "$2" = "view" ]; then if grep -q -- '--undo' '${logFile}'; then echo '{"isDraft":${fail.draftAfterUndo ?? isDraft}}'; else echo '{"isDraft":${isDraft}}'; fi; exit 0; fi`,
    ...(fail.undo ? ['case "$*" in *--undo*) echo boom >&2; exit 1 ;; esac'] : []),
    ...(fail.undoNoop ? ['case "$*" in *--undo*) echo \'! Pull request acme/widgets#7 is already "in draft"\' >&2; exit 0 ;; esac'] : []),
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

for (const [name, fail, expected] of [
  ["the isDraft pre-read fails", { view: true }, "held"],
  ["`pr ready --undo` fails and the PR is now draft", { undo: true, draftAfterUndo: true }, "held"],
  ["`pr ready --undo` fails and the PR is confirmed still non-draft", { undo: true, draftAfterUndo: false }, false],
] as const) {
  test(`ensureFreshHeadRun toggle: ${name} -> ${String(expected)}, never close/reopen/ready`, async () => {
    await withFakeGh(false, async (log) => {
      const res = await ensureFreshHeadRun("acme/widgets", 7, "toggle", async () => {}, async () => true);
      assertEquals(res, expected);
      const calls = log();
      assertEquals(calls.filter((c) => / pr (close|reopen) /.test(` ${c} `) || /^pr ready 7 --repo acme\/widgets$/.test(c)), []);
    }, fail);
  });
}

test("ensureFreshHeadRun toggle: an operator convert racing the pre-read (undo is a no-op) is held even when the count verifies", async () => {
  await withFakeGh(
    false,
    async (log) => {
      let owned = false;
      const res = await ensureFreshHeadRun(
        "acme/widgets",
        7,
        "toggle",
        async () => {
          owned = true;
        },
        // The operator's own transition satisfies `before + 1` — the aggregate count alone would adopt it.
        async () => true,
      );
      assertEquals(res, "held");
      assertEquals(owned, false);
      assertEquals(log().filter((l) => l.startsWith("pr ready")), ["pr ready 7 --repo acme/widgets --undo"]);
    },
    { undoNoop: true },
  );
});
