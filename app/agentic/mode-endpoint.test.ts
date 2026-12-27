// Tests for app/agentic/mode-endpoint.ts — the loopback-only `GET /agentic/mode` probe (issue #1211).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  AGENTIC_MODE_PATH,
  type AgenticMode,
  agenticModeResponse,
  isLoopbackPeer,
  mountAgenticModeEndpoint,
  PROXIED_HEADER,
} from "./mode-endpoint.ts";

const req = (over: { url?: string; method?: string; remote?: string; headers?: Record<string, string> }) => ({
  url: over.url ?? AGENTIC_MODE_PATH,
  method: over.method ?? "GET",
  headers: over.headers ?? {},
  socket: { remoteAddress: over.remote ?? "127.0.0.1" },
});

test("isLoopbackPeer: 127/8, ::1 and IPv4-mapped loopback only", () => {
  for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"]) assertEquals(isLoopbackPeer(a), true);
  for (const a of ["10.0.0.1", "::ffff:10.0.0.1", "0.0.0.0", "", undefined]) assertEquals(isLoopbackPeer(a), false);
});

test("loopback GET reports the effective mode", () => {
  for (const mode of ["secure", "local"] satisfies AgenticMode[]) {
    assertEquals(agenticModeResponse(req({ url: `${AGENTIC_MODE_PATH}?x=1` }), mode), { status: 200, body: { mode } });
  }
});

test("non-loopback peers and proxied requests are refused", () => {
  assertEquals(agenticModeResponse(req({ remote: "192.168.1.5" }), "secure")?.status, 403);
  assertEquals(agenticModeResponse(req({ headers: { [PROXIED_HEADER]: "1" } }), "secure")?.status, 403);
});

test("other methods get 405; other paths are not ours", () => {
  assertEquals(agenticModeResponse(req({ method: "POST" }), "secure")?.status, 405);
  assertEquals(agenticModeResponse(req({ url: "/agentic" }), "secure"), null);
  assertEquals(agenticModeResponse(req({ url: "/agentic/mode/x" }), "secure"), null);
});

test("mount: serves the probe over a real server, delegates the rest, teardown restores", async () => {
  const server: Server = createServer((_q, res) => res.end("app-handled"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const teardown = mountAgenticModeEndpoint(server, () => "secure");
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}${AGENTIC_MODE_PATH}`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "application/json");
    assertEquals(await res.json(), { mode: "secure" });
    const proxied = await fetch(`${base}${AGENTIC_MODE_PATH}`, { headers: { [PROXIED_HEADER]: "1" } });
    assertEquals(proxied.status, 403);
    await proxied.body?.cancel();
    assertEquals(await (await fetch(`${base}/app/x`)).text(), "app-handled");
    teardown();
    assertEquals(await (await fetch(`${base}${AGENTIC_MODE_PATH}`)).text(), "app-handled");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
