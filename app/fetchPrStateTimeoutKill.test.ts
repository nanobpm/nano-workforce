// PR #1307 review (3): `fetchPrState`'s deadline must CANCEL the gh snapshot subprocess, not merely
// stop awaiting it — repeated bounded probes must never accumulate hung `gh` children.
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("fetchPrState timeoutMs kills the hung gh snapshot child on expiry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-gh-"));
  const pidFile = join(dir, "pid");
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
  chmodSync(gh, 0o755);
  const oldPath = process.env.PATH;
  const oldTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.PATH = `${dir}:${oldPath ?? ""}`;
  process.env.NANO_PR_GITHUB_TRANSPORT = "gh";
  try {
    const { fetchPrState } = await import("./github.ts");
    await assert.rejects(fetchPrState("o/r", 1, "", { fresh: true, timeoutMs: 1500 }), /timed out/);
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the gh child was killed when the deadline expired");
  } finally {
    process.env.PATH = oldPath;
    if (oldTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = oldTransport;
  }
});
