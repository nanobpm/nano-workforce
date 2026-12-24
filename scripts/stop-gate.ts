// The Stop-hook CLI over the canonical stop gate (issue #1947, app/stopGate.ts). The harness installs it
// as a per-job nano-coder `[[hooks.Stop]]` hook in an implementing agent's workspace:
//
//   node --experimental-strip-types scripts/stop-gate.ts --workspace <dir> --state <file> [--command <cmd>]
//
// Exit 0 → the agent may finish; exit 2 → it is sent back with the failing output tail (stderr).
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runStopGate, STOP_GATE_MAX_ATTEMPTS } from "../app/stopGate.ts";

export function parseArgs(argv: readonly string[]): { workspace: string; statePath: string; setting: string | null; maxAttempts: number } {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const workspace = get("--workspace") ?? process.cwd();
  const max = Number(get("--max-attempts"));
  return {
    workspace,
    statePath: get("--state") ?? `${workspace}/../.nwf-stop-gate.json`,
    setting: get("--command"),
    maxAttempts: Number.isInteger(max) && max > 0 ? max : STOP_GATE_MAX_ATTEMPTS,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = runStopGate(parseArgs(process.argv.slice(2)));
  process.stderr.write(`${r.message}\n`);
  process.exit(r.exitCode);
}
