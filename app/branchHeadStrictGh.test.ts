// Issue #1198 review: on the gh transport, only an explicit HTTP 404 proves a branch absent. A DNS /
// transport failure ("no such host", "not found" in an error string) must THROW, never resolve null —
// otherwise `sliceBranchAbsentAtStart` is recorded from an unknown and a leftover branch passes the
// ownership guard.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchBranchHeadStrict } from "./github.ts";

async function withGhFailing<T>(stderr: string, fn: () => Promise<T>): Promise<T> {
  const bin = await mkdtemp(join(tmpdir(), "gh-stub-"));
  await writeFile(join(bin, "msg"), stderr);
  await writeFile(join(bin, "gh"), `#!/usr/bin/env bash\ncat "${join(bin, "msg")}" >&2\nexit 1\n`, { mode: 0o755 });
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

test("fetchBranchHeadStrict (gh): an explicit HTTP 404 resolves null", async () => {
  const sha = await withGhFailing("gh: Not Found (HTTP 404)", () => fetchBranchHeadStrict("o/r", "feat/x", ""));
  assert.equal(sha, null);
});

for (const msg of [
  'Get "https://api.github.com/repos/o/r/git/ref/heads/feat/x": dial tcp: lookup api.github.com: no such host',
  "error connecting to api.github.com: not found",
  "gh: Server Error (HTTP 502) 404 page",
]) {
  test(`fetchBranchHeadStrict (gh): a non-404 failure throws — ${msg.slice(0, 40)}`, async () => {
    await assert.rejects(withGhFailing(msg, () => fetchBranchHeadStrict("o/r", "feat/x", "")));
  });
}
