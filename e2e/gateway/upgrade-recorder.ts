// Test-only preload for the real-gateway agentic E2E (issue #1726). Loaded into the REAL Workforce
// app with `node --import`, it changes nothing about the app except two observable hooks:
//
//   - every HTTP `upgrade` the app's server receives is appended (url + headers) as one JSON line to
//     the file named by `NWF_E2E_UPGRADE_LOG`, so the test can prove which upgrades reached the app
//     and that the gateway's forwarded upgrade carried `x-nanobpm-proxied`;
//   - with `NWF_E2E_HIDE_AGENTIC_MODE=1` it answers `GET /agentic/mode` with 404 before the app's own
//     handler runs, standing in for an app build that does not ship the endpoint. A request carrying
//     the `READINESS_QUERY` (the test's own readiness probe) still reaches the real handler, so the
//     test can tell "app fully initialised" from "endpoint not mounted yet".

import { appendFileSync } from "node:fs";
import { Server } from "node:http";
import { READINESS_QUERY } from "./readiness.ts";

const upgradeLog = process.env.NWF_E2E_UPGRADE_LOG;
const hideMode = process.env.NWF_E2E_HIDE_AGENTIC_MODE === "1";
const originalEmit = Server.prototype.emit;

Server.prototype.emit = function emit(this: Server, event: string | symbol, ...args: unknown[]): boolean {
  const req = args[0];
  if (event === "upgrade" && upgradeLog && isRequestLike(req)) {
    appendFileSync(upgradeLog, `${JSON.stringify({ url: req.url, headers: req.headers })}\n`);
  }
  const res = args[1];
  if (event === "request" && hideMode && isRequestLike(req) && isResponseLike(res)) {
    const [path, query = ""] = (req.url ?? "").split("?");
    if (path === "/agentic/mode" && !query.split("&").includes(READINESS_QUERY)) {
      res.statusCode = 404;
      res.end("not found");
      return true;
    }
  }
  return Reflect.apply(originalEmit, this, [event, ...args]);
};

function isRequestLike(v: unknown): v is { url?: string; headers: Record<string, unknown> } {
  return typeof v === "object" && v !== null && "headers" in v;
}

function isResponseLike(v: unknown): v is { statusCode: number; end(body: string): void } {
  return typeof v === "object" && v !== null && "end" in v && typeof v.end === "function";
}
