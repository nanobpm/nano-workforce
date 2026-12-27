// A fake `gh` CLI for the close-intent restart e2e (issue #1857). It serves ONE pull request from a JSON
// state file (`FAKE_GH_STATE`) and answers exactly the `gh` invocations the close+reopen nudge makes:
// `pr close`, `pr reopen`, `pr view --json state[,closedAt]`, the issue-events listing, and the viewer
// login. Every call is logged; anything else fails loudly (exit 1) and is recorded as an escape.
//
// Fault injection, configured in the state file:
//   - `hang` ({ match, apply }): the first call whose args contain `match` records its pid in `hungPid`
//     and then blocks forever, so the test can SIGKILL the app mid-protocol. With `apply: true` the
//     mutation lands on "GitHub" first (the response is lost); with `apply: false` it never lands.
//   - `staleViews`: states served, oldest first, to `pr view --json state…` before the true state — a
//     lagging replica (a delayed or stale read).
//
// Run by a generated `gh` shell shim (`installFakeGh`), never directly.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface FakeGhEvent {
  id: number;
  event: "closed" | "reopened";
  actor: { login: string };
  created_at: string;
}

export interface FakeGhState {
  repo: string;
  number: number;
  viewer: string;
  state: "OPEN" | "CLOSED";
  closedAt: string | null;
  events: FakeGhEvent[];
  nextEventId: number;
  closes: number;
  reopens: number;
  calls: string[][];
  escapes: string[][];
  hang: { match: string; apply: boolean } | null;
  hungPid: number | null;
  staleViews: ("OPEN" | "CLOSED")[];
}

export function readFakeGhState(path: string): FakeGhState {
  // biome-ignore lint/plugin: test-only JSON state written by this module
  return JSON.parse(readFileSync(path, "utf8")) as FakeGhState;
}

export function writeFakeGhState(path: string, s: FakeGhState): void {
  // Atomic: a concurrent reader (the test polls this file while the fake gh rewrites it from another
  // process) must never see a truncated/partial snapshot, so write a sibling and rename it over.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, path);
}

function main(): void {
  const path = process.env.FAKE_GH_STATE;
  if (!path) {
    process.stderr.write("fake gh: FAKE_GH_STATE unset\n");
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const s = readFakeGhState(path);
  s.calls.push(args);
  const joined = args.join(" ");
  const ref = `${s.repo}#${s.number}`;
  const isClose = args[0] === "pr" && args[1] === "close";
  const isReopen = args[0] === "pr" && args[1] === "reopen";
  const hang = s.hang !== null && joined.includes(s.hang.match) ? s.hang : null;
  const mutate = (): void => {
    const at = new Date().toISOString();
    if (isClose && s.state === "OPEN") {
      s.state = "CLOSED";
      s.closedAt = at;
      s.closes++;
      s.events.push({ id: s.nextEventId++, event: "closed", actor: { login: s.viewer }, created_at: at });
    } else if (isReopen && s.state === "CLOSED") {
      s.state = "OPEN";
      s.closedAt = null;
      s.reopens++;
      s.events.push({ id: s.nextEventId++, event: "reopened", actor: { login: s.viewer }, created_at: at });
    }
  };
  if (hang) {
    if (hang.apply) mutate();
    s.hang = null;
    s.hungPid = process.pid;
    writeFakeGhState(path, s);
    // Block until killed: the app is crashed while this call is in flight.
    setInterval(() => {}, 1 << 30);
    return;
  }
  let out = "";
  let err = "";
  let code = 0;
  if ((isClose || isReopen) && args[2] === String(s.number) && args.includes(s.repo)) {
    if (isClose && s.state === "CLOSED") err = `! Pull request ${ref} is already closed\n`;
    else if (isReopen && s.state === "OPEN") err = `! Pull request ${ref} is already open\n`;
    mutate();
    if (err === "") out = `✓ ${isClose ? "Closed" : "Reopened"} pull request ${ref}\n`;
  } else if (args[0] === "pr" && args[1] === "view" && args[2] === String(s.number) && args.includes("--json")) {
    const fields = args[args.indexOf("--json") + 1] ?? "";
    const stale = fields.startsWith("state") ? s.staleViews.shift() : undefined;
    const state = stale ?? s.state;
    const view: Record<string, unknown> = { state };
    if (fields.includes("closedAt")) view.closedAt = state === "CLOSED" ? (stale ? null : s.closedAt) : null;
    out = JSON.stringify(view);
  } else if (args[0] === "api" && args[1] === "graphql" && joined.includes("viewer")) {
    out = JSON.stringify({ data: { viewer: { login: s.viewer }, rateLimit: { cost: 1 } } });
  } else if (args[0] === "api" && args[1] === "user") {
    out = `${s.viewer}\n`;
  } else if (args[0] === "api" && args[1] === `repos/${s.repo}/issues/${s.number}/events?per_page=100`) {
    out = JSON.stringify([s.events]);
  } else {
    s.escapes.push(args);
    err = `fake gh: unsupported invocation: ${joined}\n`;
    code = 1;
  }
  writeFakeGhState(path, s);
  process.stdout.write(out);
  process.stderr.write(err);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
