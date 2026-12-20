// Issue #1507: end-to-end Falcon coverage for the oca-js engine client (follow-up to issue #1486).
//
// `engineClientOca.test.ts` only proves the Falcon WebSocket upgrade is ATTEMPTED (with auth). This
// file drives the real oca-js client and urban's job adapter against a Falcon-speaking stub engine
// and asserts the whole job lifecycle over the socket:
//   - jobs are pushed over Falcon (no REST activation) and complete / fail / BPMN-error outcomes are
//     acknowledged as Falcon command frames with Zeebe-parity payloads;
//   - a dropped socket is reconnected and the subscription resumed, so jobs keep flowing;
//   - an engine that advertises Falcon but refuses the upgrade falls back to REST long-polling;
//   - in every case the boot-log line and `/app/api/version` `workerTransport` report the transport
//     the workers ACTUALLY selected.
//
// The stub speaks the minimal RFC 6455 subset the client uses (unfragmented text frames, client →
// server masked), so no WebSocket server dependency is needed.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import { BpmnError, createNanoSdkEngineClient } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import getVersion from "../operations/getVersion.ts";
import { createAuthenticatedEngineClient } from "./engineAuth.ts";
import {
  resetWorkerTransportsForTest,
  selectedWorkerTransport,
  trackWorkerTransports,
  watchWorkerTransport,
} from "./workerTransport.ts";

type Frame = Record<string, unknown> & { type: string };

/** Encode one unmasked server → client text frame. */
function encodeText(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** One server-side WebSocket connection: decodes client frames, sends JSON frames. */
class StubSocket {
  private buf = Buffer.alloc(0);
  closed = false;
  private readonly socket: Socket;
  constructor(socket: Socket, onFrame: (f: Frame, conn: StubSocket) => void) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const decoded = this.next();
        if (!decoded) break;
        if (decoded.opcode === 0x8) {
          this.destroy();
          return;
        }
        if (decoded.opcode !== 0x1) continue; // ping/pong/binary: not used by the client
        try {
          onFrame(JSON.parse(decoded.payload.toString("utf8")), this);
        } catch {
          // malformed client frame — ignore, like the engine would
        }
      }
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {
      this.closed = true;
    });
  }
  private next(): { opcode: number; payload: Buffer } | undefined {
    const b = this.buf;
    if (b.length < 2) return undefined;
    const opcode = (b[0] ?? 0) & 0x0f;
    const masked = ((b[1] ?? 0) & 0x80) !== 0;
    let len = (b[1] ?? 0) & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      len = Number(b.readBigUInt64BE(2));
      off = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (b.length < off + maskLen + len) return undefined;
    const mask = b.subarray(off, off + maskLen);
    const payload = Buffer.from(b.subarray(off + maskLen, off + maskLen + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    this.buf = b.subarray(off + maskLen + len);
    return { opcode, payload };
  }
  send(frame: Frame): void {
    if (!this.closed) this.socket.write(encodeText(JSON.stringify(frame)));
  }
  /** Drop the TCP connection abruptly (no close handshake) — a network blip. */
  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

function job(jobKey: string, type: string): Record<string, unknown> {
  return {
    jobKey,
    type,
    processInstanceKey: "1",
    processDefinitionKey: "2",
    processDefinitionId: "p",
    processDefinitionVersion: 1,
    elementId: "task",
    elementInstanceKey: "3",
    retries: 3,
    deadline: Date.now() + 60_000,
    variables: { in: 1 },
    customHeaders: {},
    worker: "w",
    tenantId: "<default>",
    kind: "BPMN_ELEMENT",
    listenerEventType: "UNSPECIFIED",
  };
}

interface StubOptions {
  /** Advertise Falcon on /v2/topology but refuse every WebSocket upgrade. */
  refuseUpgrade?: boolean;
  /** Record Falcon job commands but withhold their `commandResult` until the test calls `ack()`. */
  holdAcks?: boolean;
}

/** A stub Nano engine: REST (topology + job activation/commands) plus a Falcon WebSocket endpoint.
 *  Each job type is handed out ONCE, over whichever transport subscribes/polls first. */
async function falconEngineStub(jobTypes: string[], opts: StubOptions = {}) {
  const pending = new Map(jobTypes.map((t, i) => [t, String(9100 + i)]));
  const falconCommands: Frame[] = [];
  const restCommands: { path: string; body: unknown }[] = [];
  const restActivations: string[] = [];
  const subscribes: { conn: number; jobType: string }[] = [];
  const connections: StubSocket[] = [];
  const refused: Socket[] = [];
  const heldAcks: { frame: Frame; conn: StubSocket }[] = [];
  let upgrades = 0;

  const take = (type: string): string | undefined => {
    const key = pending.get(type);
    pending.delete(type);
    return key;
  };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const path = (req.url ?? "").replace(/^\/v2/, "").split("?")[0] ?? "";
      const body: { type?: string } | undefined = raw ? JSON.parse(raw) : undefined;
      let reply: unknown = {};
      if (path === "/topology") reply = { brokers: [], nano: { engine: "nanobpmn", falconPath: "/falcon" } };
      else if (path === "/jobs/activation") {
        const type = body?.type ?? "";
        restActivations.push(type);
        const key = take(type);
        reply = { jobs: key ? [job(key, type)] : [] };
      } else if (path.startsWith("/jobs/")) {
        restCommands.push({ path, body });
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    upgrades += 1;
    const wsKey = req.headers["sec-websocket-key"];
    if (opts.refuseUpgrade || typeof wsKey !== "string" || !(req.url ?? "").endsWith("/falcon")) {
      // A refused upgrade socket is detached from the HTTP server (closeAllConnections can't see it)
      // and the client may reset it after reading the 503: own its error and its teardown, or the
      // reset surfaces as an uncaught ECONNRESET after the test ends.
      socket.on("error", () => {});
      refused.push(socket);
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const connIndex = connections.length;
    const conn = new StubSocket(socket, (f, c) => {
      if (f.type === "subscribe") {
        const jobType = String(f["jobType"]);
        subscribes.push({ conn: connIndex, jobType });
        const key = take(jobType);
        if (key) c.send({ type: "job", job: job(key, jobType) });
      } else if (f.type === "completeJob" || f.type === "failJob" || f.type === "throwError") {
        falconCommands.push(f);
        if (opts.holdAcks) heldAcks.push({ frame: f, conn: c });
        else c.send({ type: "commandResult", corr: f["corr"], status: 204 });
      }
    });
    connections.push(conn);
    conn.send({ type: "welcome", submissionCredits: 0, heartbeatMs: 0 });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    rest: `http://127.0.0.1:${port}/v2`,
    falconCommands,
    restCommands,
    restActivations,
    subscribes,
    connections,
    get upgrades() {
      return upgrades;
    },
    /** Send a reply for an arbitrary correlation id on the connection that carried `frame`. */
    replyWithCorr(frame: Frame, corr: unknown) {
      const held = heldAcks.find((h) => h.frame === frame);
      assert(held !== undefined, "the command's ack is held");
      held.conn.send({ type: "commandResult", corr, status: 204 });
    },
    /** Release the held ack of `frame` with its matching correlation id. */
    ack(frame: Frame) {
      const i = heldAcks.findIndex((h) => h.frame === frame);
      assert(i >= 0, "the command's ack is held");
      const [held] = heldAcks.splice(i, 1);
      held?.conn.send({ type: "commandResult", corr: frame["corr"], status: 204 });
    },
    /** Make a job type available again (pushed on the next subscribe / activation). */
    offer(jobType: string, jobKey: string) {
      pending.set(jobType, jobKey);
    },
    close() {
      for (const c of connections) c.destroy();
      for (const s of refused) s.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

async function until(what: string, cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

type Settled = { state: "pending" | "resolved" | "rejected"; error?: unknown };

/** Capture the promise of every job command (`complete` / `fail` / `error`) the adapter issues, by
 *  wrapping the oca-js job handed to each worker's handler, so a test can observe the command's
 *  settlement (resolved only once its matching `commandResult` is correlated). */
function captureJobCommands(client: { createJobWorker: (...args: never[]) => unknown }): Map<string, Settled> {
  const settled = new Map<string, Settled>();
  const original = client.createJobWorker.bind(client) as (cfg: Record<string, unknown>) => unknown;
  const wrapped = (cfg: Record<string, unknown>): unknown => {
    const handler = cfg["jobHandler"] as (j: Record<string, unknown>) => unknown;
    return original({
      ...cfg,
      jobHandler: (j: Record<string, unknown>) => {
        for (const m of ["complete", "fail", "error"]) {
          const fn = j[m];
          if (typeof fn !== "function") continue;
          const bound = fn.bind(j) as (...a: unknown[]) => Promise<unknown>;
          j[m] = (...a: unknown[]) => {
            const s: Settled = { state: "pending" };
            settled.set(`${m}:${String(j["jobKey"])}`, s);
            const p = bound(...a);
            p.then(
              () => {
                s.state = "resolved";
              },
              (error: unknown) => {
                s.state = "rejected";
                s.error = error;
              },
            );
            return p;
          };
        }
        return handler(j);
      },
    });
  };
  Object.defineProperty(client, "createJobWorker", { value: wrapped, configurable: true, writable: true });
  return settled;
}

/** Let any already-queued socket data and promise reactions run. */
const settle = () => new Promise((r) => setTimeout(r, 100));

async function versionTransport(): Promise<unknown> {
  const res = await getVersion(
    {
      req: {
        method: "GET",
        path: "/app/api/version",
        query: new URLSearchParams(),
        headers: new Headers(),
        text: async () => "",
      },
      params: {},
      query: {},
      body: undefined,
    } as never,
    { log: noopLog() } as never,
  );
  return (res as { body: { workerTransport?: unknown } }).body.workerTransport;
}

test("Falcon: jobs are pushed over the socket and complete / fail / BPMN-error are acked as Falcon commands", async () => {
  resetWorkerTransportsForTest();
  const stub = await falconEngineStub(["falcon-complete", "falcon-fail", "falcon-bpmn"], { holdAcks: true });
  const { client } = createAuthenticatedEngineClient({ restAddress: stub.rest, transport: "auto", env: {} });
  const commands = captureJobCommands(client);
  trackWorkerTransports(client);
  const engine = await createNanoSdkEngineClient({ client });
  const logs: string[] = [];
  const stopWatch = watchWorkerTransport((m) => logs.push(m), { requested: "auto", intervalMs: 20 });
  try {
    await engine.registerWorker("falcon-complete", (j) => ({ out: j.variables.in }));
    await engine.registerWorker("falcon-fail", () => {
      throw new Error("transient");
    });
    await engine.registerWorker("falcon-bpmn", () => {
      throw new BpmnError("E_MODELLED", "modelled outcome");
    });
    await until("three Falcon job commands", () => stub.falconCommands.length >= 3);

    const byType = Object.fromEntries(stub.falconCommands.map((f) => [f.type, f]));
    assertEquals(byType["completeJob"]?.["jobKey"], "9100");
    assertEquals(byType["completeJob"]?.["variables"], { out: 1 });
    assertEquals(byType["failJob"]?.["jobKey"], "9101");
    assertEquals(byType["failJob"]?.["errorMessage"], "transient");
    assertEquals(byType["failJob"]?.["retries"], 2, "a generic failure decrements the job's retries");
    assertEquals(byType["throwError"]?.["jobKey"], "9102");
    assertEquals(byType["throwError"]?.["errorCode"], "E_MODELLED");
    assertEquals(byType["throwError"]?.["errorMessage"], "modelled outcome");

    // Each command promise stays pending until ITS matching commandResult arrives: a reply carrying
    // a different correlation id must not settle it, and the matching reply must resolve it.
    const keyOf = { completeJob: "complete:9100", failJob: "fail:9101", throwError: "error:9102" } as const;
    await settle();
    for (const k of Object.values(keyOf)) assertEquals(commands.get(k)?.state, "pending", `${k} awaits its ack`);
    const [firstCmd, ...rest] = stub.falconCommands;
    assert(firstCmd !== undefined, "a command was sent");
    stub.replyWithCorr(firstCmd, "no-such-correlation");
    await settle();
    for (const k of Object.values(keyOf)) assertEquals(commands.get(k)?.state, "pending", `${k} ignores a foreign ack`);
    for (const f of [firstCmd, ...rest]) {
      stub.ack(f);
      const key = keyOf[f.type as keyof typeof keyOf];
      await until(`${key} resolves on its ack`, () => commands.get(key)?.state !== "pending");
      assertEquals(commands.get(key)?.state, "resolved", `${key} resolves successfully`);
      for (const other of stub.falconCommands.filter((o) => o !== f && stub.falconCommands.indexOf(o) > stub.falconCommands.indexOf(f))) {
        const ok = keyOf[other.type as keyof typeof keyOf];
        assertEquals(commands.get(ok)?.state, "pending", `${ok} is not settled by another command's ack`);
      }
    }

    assertEquals(stub.restActivations, [], "no job was activated over REST");
    assertEquals(stub.restCommands, [], "no job command went over REST");
    assertEquals(selectedWorkerTransport(), "falcon");
    assertEquals(await versionTransport(), "falcon");
    // Startup may log intermediate `mixed` summaries while workers settle; wait for the final one.
    const falconLine = "engine job workers: transport=falcon (CAMUNDA_TRANSPORT=auto)";
    await until("the boot log reports falcon", () => logs.at(-1) === falconLine);
    assertEquals(logs.at(-1), falconLine);
  } finally {
    stopWatch();
    await engine.close();
    stub.close();
    resetWorkerTransportsForTest();
  }
});

test("Falcon: a dropped socket is reconnected, the subscription resumed, and jobs keep flowing", async () => {
  resetWorkerTransportsForTest();
  const stub = await falconEngineStub(["falcon-reconnect"], { holdAcks: true });
  const { client } = createAuthenticatedEngineClient({ restAddress: stub.rest, transport: "auto", env: {} });
  const commands = captureJobCommands(client);
  trackWorkerTransports(client);
  const engine = await createNanoSdkEngineClient({ client });
  try {
    await engine.registerWorker("falcon-reconnect", () => ({ seen: "after-reconnect" }));
    await until("the first job is completed over Falcon", () => stub.falconCommands.length >= 1);
    assertEquals(stub.falconCommands[0]?.["jobKey"], "9100");
    await settle();
    assertEquals(commands.get("complete:9100")?.state, "pending", "the first completion awaits its ack");
    stub.ack(stub.falconCommands[0] as Frame);
    await until("the first completion resolves", () => commands.get("complete:9100")?.state !== "pending");
    assertEquals(commands.get("complete:9100")?.state, "resolved");

    // Network blip: drop the live socket, then offer a second job.
    const first = stub.connections[0];
    assert(first !== undefined, "a Falcon connection was opened");
    stub.offer("falcon-reconnect", "9200");
    first.destroy();

    await until("the worker reconnects and re-subscribes", () => stub.subscribes.some((s) => s.conn >= 1));
    await until("the second job is completed over the new socket", () => stub.falconCommands.length >= 2);
    assertEquals(stub.falconCommands[1]?.["jobKey"], "9200");
    assertEquals(stub.falconCommands[1]?.["variables"], { seen: "after-reconnect" });
    stub.ack(stub.falconCommands[1] as Frame);
    await until("the second completion resolves", () => commands.get("complete:9200")?.state !== "pending");
    assertEquals(commands.get("complete:9200")?.state, "resolved", "the ack on the new socket resolves it");
    assert(stub.upgrades >= 2, "the client opened a second WebSocket");
    assertEquals(stub.restActivations, [], "a reconnect does not fall back to REST");
    assertEquals(selectedWorkerTransport(), "falcon");
    assertEquals(await versionTransport(), "falcon");
  } finally {
    await engine.close();
    stub.close();
    resetWorkerTransportsForTest();
  }
});

test("Falcon refused: auto falls back to REST, jobs complete over REST, and the transport reports rest", async () => {
  resetWorkerTransportsForTest();
  const stub = await falconEngineStub(["falcon-fallback"], { refuseUpgrade: true });
  const { client } = createAuthenticatedEngineClient({ restAddress: stub.rest, transport: "auto", env: {} });
  trackWorkerTransports(client);
  const engine = await createNanoSdkEngineClient({ client });
  const logs: string[] = [];
  const stopWatch = watchWorkerTransport((m) => logs.push(m), { requested: "auto", intervalMs: 20 });
  try {
    await engine.registerWorker("falcon-fallback", (j) => ({ out: j.variables.in }));
    await until("the job is completed over REST", () => stub.restCommands.length >= 1);
    assert(stub.upgrades >= 1, "the worker tried the Falcon upgrade first");
    assertEquals(stub.restCommands[0]?.path, "/jobs/9100/completion");
    assertEquals((stub.restCommands[0]?.body as { variables?: unknown } | undefined)?.variables, { out: 1 });
    assertEquals(stub.falconCommands, []);
    assertEquals(selectedWorkerTransport(), "rest");
    assertEquals(await versionTransport(), "rest");
    const restLine = "engine job workers: transport=rest (CAMUNDA_TRANSPORT=auto)";
    await until("the boot log reports rest", () => logs.at(-1) === restLine);
    assertEquals(logs.at(-1), restLine);
  } finally {
    stopWatch();
    await engine.close();
    stub.close();
    resetWorkerTransportsForTest();
  }
});
