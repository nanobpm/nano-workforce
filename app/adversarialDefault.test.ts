// Issue #883: the adversarial-review stage is off by default; the env var opts in.
import { test } from "node:test";
import { strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";

function passesWith(env: Record<string, string | undefined>): number {
  const childEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k];
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e",
      `const m = await import(${JSON.stringify(new URL("./serviceConfig.ts", import.meta.url).href)}); console.log(m.MAX_ADVERSARIAL_PASSES);`],
    { env: childEnv, encoding: "utf8" },
  );
  strictEqual(r.status, 0, r.stderr);
  return Number(r.stdout.trim().split("\n").pop());
}

test("adversarial-review stage is disabled by default (#883)", () => {
  strictEqual(passesWith({ NANO_PR_MAX_ADVERSARIAL_PASSES: undefined }), 0);
});

test("NANO_PR_MAX_ADVERSARIAL_PASSES=1 still enables the stage", () => {
  strictEqual(passesWith({ NANO_PR_MAX_ADVERSARIAL_PASSES: "1" }), 1);
});
