// Issue #1221: the merge loop recorded `mergeStatus = "merged"` for a PR GitHub still reported OPEN
// (nanobpm/nano-workforce#1137). `gh pr merge` exiting 0 without the literal "merge queue" text was
// taken as proof of landing. A terminal `merged` now requires GitHub to confirm MERGED + mergedAt.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConfirmedMerged, mergePr } from "./github.ts";

async function withGhStub<T>(prView: string, fn: () => Promise<T>): Promise<T> {
  const bin = await mkdtemp(join(tmpdir(), "gh-stub-"));
  const script = `#!/usr/bin/env bash
if [[ "$*" == *"pr merge"* ]]; then
  exit 0
elif [[ "$*" == *"pr view"* ]]; then
  echo '${prView}'
else
  echo "unexpected gh args: $*" >&2
  exit 1
fi
`;
  await writeFile(join(bin, "gh"), script, { mode: 0o755 });
  const prevPath = process.env.PATH;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "gh";
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    await rm(bin, { recursive: true, force: true });
  }
}

const OPTS = { method: "squash" as const, admin: false };

test("#1221 mergePr: a silent zero-exit `gh pr merge` on a still-OPEN PR is NOT reported merged", async () => {
  const res = await withGhStub('{"state":"OPEN","mergedAt":null}', () => mergePr("o/r", 1137, "", OPTS));
  assert.equal(res?.outcome, "queued", "an unconfirmed merge parks on the bounded landed race, never terminal");
});

test("#1221 mergePr: a zero-exit merge GitHub confirms (MERGED + mergedAt) is reported merged", async () => {
  const res = await withGhStub('{"state":"MERGED","mergedAt":"2026-12-01T08:05:00Z"}', () =>
    mergePr("o/r", 1137, "", OPTS),
  );
  assert.equal(res?.outcome, "merged");
});

test("#1221 isConfirmedMerged requires BOTH state MERGED and a mergedAt", () => {
  assert.equal(isConfirmedMerged({ state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" }), true);
  assert.equal(isConfirmedMerged({ state: "MERGED", mergedAt: null }), false);
  assert.equal(isConfirmedMerged({ state: "OPEN", mergedAt: "2026-12-01T00:00:00Z" }), false);
  assert.equal(isConfirmedMerged({ state: "OPEN", mergedAt: null }), false);
  assert.equal(isConfirmedMerged(null), false);
});
