// Issue #1537 review: on the gh transport the branch-rules read must page one request at a time, so
// a FAILED later page never discards a `required_linear_history` hit already observed on page 1
// (a `gh api --paginate --slurp` call rejects whole on any page failure).
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchBaseRequiresLinearHistory } from "./github.ts";

test("fetchBaseRequiresLinearHistory (gh): a page-1 hit survives a failing page 2 and unreadable protection", async () => {
  const bin = await mkdtemp(join(tmpdir(), "gh-stub-"));
  const page1 = JSON.stringify([...Array.from({ length: 99 }, () => ({ type: "pull_request" })), { type: "required_linear_history" }]);
  await writeFile(join(bin, "page1.json"), page1);
  await writeFile(
    join(bin, "gh"),
    `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in --paginate) echo "paginate unsupported" >&2; exit 1;; esac; done\n` +
      `case "$*" in *"page=1"*) cat "${join(bin, "page1.json")}"; exit 0;; esac\necho "gh: Server Error (HTTP 502)" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "gh";
  try {
    assert.equal(await fetchBaseRequiresLinearHistory("o/r", "main", ""), true);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    await rm(bin, { recursive: true, force: true });
  }
});
