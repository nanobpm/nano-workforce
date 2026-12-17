// nano-workforce — loopback-only `GET /agentic/mode` (issue #1211).
//
// The nano gateway (nanobpm/nano-bpm#2917 / nanobpm/nano-bpm#2923) lets a REMOTE peer reach an app's
// `/agentic` WebSocket without gateway credentials ONLY when the app's manifest declares
// `"agentic": { "mode": "secure" }` AND the running app reports exactly `secure` here. The gateway
// probes `http://127.0.0.1:<ui-port>/agentic/mode` itself, so the endpoint is answered ONLY for a
// loopback peer that did NOT come through the gateway's proxy (which stamps {@link PROXIED_HEADER});
// anything else is refused (403) so a remote peer can never read — or spoof via the proxy — the
// probe. The body reflects the EFFECTIVE runtime mode (the mode the channel actually mounted in,
// including the env override that flips it to LOCAL), never the declared manifest mode: a channel
// that is LOCAL or disabled reports `local`, so the gateway exemption fails closed.

import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import { AGENTIC_PATH } from "./channel.ts";

/** The path the effective-mode probe is served on (on the app's own UI port). */
export const AGENTIC_MODE_PATH = `${AGENTIC_PATH}/mode`;

/** The header the nano gateway proxy stamps on every request it forwards (nano-bpm `PROXIED_HEADER`). */
export const PROXIED_HEADER = "x-nanobpm-proxied";

/** The effective agentic channel mode, as the gateway reads it. */
export type AgenticMode = "secure" | "local";

/** True when `remote` (a socket's `remoteAddress`) is a loopback peer: 127/8, ::1, or IPv4-mapped 127/8. */
export function isLoopbackPeer(remote: string | undefined): boolean {
  if (!remote) return false;
  const host = remote.toLowerCase();
  return host === "::1" || host.startsWith("127.") || host.startsWith("::ffff:127.");
}

/** The status + JSON body for a `/agentic/mode` request, or `null` when the path is not ours. */
export function agenticModeResponse(
  req: Pick<IncomingMessage, "url" | "method" | "headers"> & { socket: { remoteAddress?: string } },
  mode: AgenticMode,
): { status: number; body: Record<string, string> } | null {
  const path = (req.url ?? "").split("?")[0];
  if (path !== AGENTIC_MODE_PATH) return null;
  if (!isLoopbackPeer(req.socket.remoteAddress) || req.headers[PROXIED_HEADER] !== undefined) {
    return { status: 403, body: { error: "loopback only" } };
  }
  if (req.method !== "GET") return { status: 405, body: { error: "method not allowed" } };
  return { status: 200, body: { mode } };
}

/**
 * Prepend the `/agentic/mode` handler in front of `server`'s existing request listeners (same
 * capture-and-delegate pattern as `mountConsoleRedirect`). `mode` is read per request so the answer
 * always tracks the live channel. Returns a teardown that restores the original listener set.
 */
export function mountAgenticModeEndpoint(server: Server, mode: () => AgenticMode): () => void {
  // biome-ignore lint/plugin: runtime/framework contract boundary for Node's untyped listeners()
  const existing = server.listeners("request") as RequestListener[];
  server.removeAllListeners("request");
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const answer = agenticModeResponse(req, mode());
    if (answer !== null) {
      res.statusCode = answer.status;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      if (answer.status === 405) res.setHeader("allow", "GET");
      res.end(JSON.stringify(answer.body));
      return;
    }
    for (const listener of existing) listener.call(server, req, res);
  };
  server.on("request", handler);
  return () => {
    server.removeListener("request", handler);
    for (const listener of existing) server.on("request", listener);
  };
}
