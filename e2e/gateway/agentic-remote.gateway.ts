// Real-gateway E2E for remote `/agentic` (issue #1726, follow-up of nanobpm/nano-bpm#2917).
//
// Starts a RELEASED nano gateway binary (`NWF_GATEWAY_BIN`) with this repository as a project, lets
// the gateway run the REAL Workforce app (its own toolchain argv, plus a test-only `--import`
// preload, `upgrade-recorder.ts`), and drives the app-view proxy as a remote peer
// (`X-Forwarded-For` from a public address):
//
//   - manifest `secure` + app reporting `secure`: the right NANO_AGENTIC_SECRET connects, a wrong one
//     is closed by the app with 4401;
//   - app runtime override to LOCAL (no secret, or NANO_AGENTIC=off) or no `/agentic/mode` endpoint:
//     the gateway answers 403 and the upgrade never reaches the app;
//   - the forwarded upgrade carries `x-nanobpm-proxied` (PROXIED_HEADER), so the app never treats it
//     as a local caller.
//
// Not part of `npm run e2e` (that suite is hermetic). Run with `npm run e2e:gateway`; CI downloads
// the pinned gateway release and verifies its checksum first (.github/workflows/ci.yml).

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { request } from "node:http";
import { PROXIED_HEADER } from "../../app/agentic/mode-endpoint.ts";
import { appCaseEnv, gatewayEnv } from "./env.ts";
import { READINESS_QUERY } from "./readiness.ts";

const REPO = resolve(import.meta.dirname, "../..");
const GATEWAY_BIN = process.env.NWF_GATEWAY_BIN;
const SECRET = "e2e-agentic-secret-0123456789abcdef";
/** A documentation address (RFC 5737): what the gateway sees as a remote peer. */
const REMOTE_PEER = "203.0.113.9";
const BOOT_TIMEOUT_MS = 120_000;

const skip = GATEWAY_BIN ? false : "NWF_GATEWAY_BIN is not set (CI downloads the released gateway)";
if (!GATEWAY_BIN && process.env.CI) {
  throw new Error("NWF_GATEWAY_BIN must point at a released nano gateway binary in CI");
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => ok(port));
    });
  });
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = BOOT_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

type Upgrade = { status: number } | { opened: true; closeCode: number | null; closeReason: string };

/** Attempt the agentic WebSocket upgrade through the gateway's app-view proxy as a remote peer. */
function remoteUpgrade(gatewayPort: number, app: string, token: string): Promise<Upgrade> {
  // A raw HTTP/1.1 upgrade (no WebSocket client): it must carry X-Forwarded-For, which the
  // platform WebSocket cannot set, and only the server's close frame has to be read.
  return new Promise((ok, fail) => {
    const req = request({
      host: "127.0.0.1",
      port: gatewayPort,
      path: `/console/app-view/${app}/agentic?token=${encodeURIComponent(token)}`,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "x-forwarded-for": REMOTE_PEER,
      },
    });
    req.on("response", (res) => {
      res.resume();
      ok({ status: res.statusCode ?? 0 });
    });
    req.on("upgrade", (_res, socket, head) => {
      let buf: Buffer = head;
      // An accepted identity token keeps the socket open; give the app a moment to reject it.
      const settle = setTimeout(() => {
        socket.destroy();
        ok({ opened: true, closeCode: null, closeReason: "" });
      }, 1_500);
      // Unmasked server frame: FIN+opcode, 7-bit length (close frames are short), payload. The close
      // frame may already sit in `head` (no later `data` event), so parse it before AND after reads.
      const tryClose = (): void => {
        if (buf.length < 2 || (buf[0] & 0x0f) !== 0x8) return;
        const len = buf[1] & 0x7f;
        if (buf.length < 2 + len) return;
        clearTimeout(settle);
        socket.destroy();
        const code = len >= 2 ? buf.readUInt16BE(2) : null;
        ok({ opened: true, closeCode: code, closeReason: buf.subarray(4, 2 + len).toString() });
      };
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        tryClose();
      });
      // A socket error or a disconnect without a close frame is NOT an accepted connection: settle
      // early with a distinct outcome so the good-token assertion fails instead of the timer
      // resolving a broken gateway-to-app link as "opened".
      const terminated = (why: string): void => {
        clearTimeout(settle);
        socket.destroy();
        ok({ opened: true, closeCode: null, closeReason: `terminated before settle: ${why}` });
      };
      socket.on("error", (err: Error) => terminated(`error ${err.message}`));
      socket.on("end", () => terminated("end"));
      socket.on("close", () => terminated("close"));
      tryClose();
    });
    req.on("error", fail);
    req.end();
  });
}

interface AppCase {
  readonly name: string;
  readonly env: Record<string, string>;
}

describe("remote /agentic through a released nano gateway (real app)", { skip, timeout: 15 * 60_000 }, () => {
  let root = "";
  let gatewayPort = 0;
  let gateway: ChildProcess | undefined;
  let gatewayLog = "";
  const uiPorts = new Map<string, number>();

  const cases: AppCase[] = [
    { name: "wf-secure", env: { NANO_AGENTIC_SECRET: SECRET } },
    { name: "wf-local", env: {} },
    { name: "wf-off", env: { NANO_AGENTIC_SECRET: SECRET, NANO_AGENTIC: "off" } },
    { name: "wf-nomode", env: { NANO_AGENTIC_SECRET: SECRET, NWF_E2E_HIDE_AGENTIC_MODE: "1" } },
  ];

  const upgradeLog = (name: string) => join(root, `${name}.upgrades.jsonl`);
  const recordedUpgrades = (name: string): Array<{ url: string; headers: Record<string, string> }> =>
    existsSync(upgradeLog(name))
      ? readFileSync(upgradeLog(name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  /** A project dir that IS this repo (symlinked) with a per-case run config. */
  async function makeProject(c: AppCase): Promise<void> {
    const dir = join(root, "projects", c.name);
    mkdirSync(dir, { recursive: true });
    for (const entry of readdirSync(REPO)) {
      if (entry === ".git" || entry === "nanobpm.project.json" || entry.endsWith(".db")) continue;
      symlinkSync(join(REPO, entry), join(dir, entry));
    }
    const project = JSON.parse(readFileSync(join(REPO, "nanobpm.project.json"), "utf8"));
    const uiPort = await freePort();
    uiPorts.set(c.name, uiPort);
    project.deployTarget = `http://127.0.0.1:${gatewayPort}`;
    project.toolchain.run = [
      "node",
      "--experimental-strip-types",
      "--import",
      join(REPO, "e2e/gateway/upgrade-recorder.ts"),
      "main.ts",
    ];
    // appCaseEnv clears every agentic-mode key before applying the case's own, so a mode override in
    // the runner's shell can never change which mode a case runs in.
    project.env = appCaseEnv(
      {
        PR_REVIEW_PORT: String(uiPort),
        // Keep the GitHub poller quiet for the test's lifetime.
        NANO_REVIEW_POLL_MS: "3600000",
        NWF_E2E_UPGRADE_LOG: upgradeLog(c.name),
        // Pin the app to state the test owns: its own DB inside the (root-confined) project dir, the
        // test gateway's engine, and no engine auth — never an operator DB/engine inherited from a shell.
        NANO_APP_DB_URL: "file:./nwf-gateway-e2e.db",
        // Each case is a new database on the same engine, and the console stops an app without letting it
        // release its lease: keep the next case's wait for it short.
        NANO_APP_LEASE_TTL_MS: "2000",
        CAMUNDA_REST_ADDRESS: `http://127.0.0.1:${gatewayPort}/v2`,
        CAMUNDA_AUTH_STRATEGY: "NONE",
      },
      c.env,
    );
    writeFileSync(join(dir, "nanobpm.project.json"), JSON.stringify(project, null, 2));
  }

  const api = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${gatewayPort}${path}`, init);

  /** The app's own loopback `/agentic/mode` answer (a direct, unproxied loopback peer). */
  async function directMode(name: string): Promise<{ status: number; body: string }> {
    const res = await fetch(`http://127.0.0.1:${uiPorts.get(name)}/agentic/mode`);
    return { status: res.status, body: await res.text() };
  }

  async function runApp(name: string): Promise<void> {
    const res = await api(`/console/api/projects/${name}/run`, { method: "POST" });
    assert.equal(res.status, 200, `run ${name}: ${await res.text()}`);
    // Ready only once the app answers the mode probe with a mode: `/agentic/mode` is mounted after
    // the HTTP server starts listening, so an early 404/503 is NOT readiness. The readiness query
    // reaches the real handler even when the recorder hides the endpoint (wf-nomode).
    try {
      await waitFor(`${name} to serve /agentic/mode`, async () => {
        const r = await fetch(`http://127.0.0.1:${uiPorts.get(name)}/agentic/mode?${READINESS_QUERY}`);
        if (r.status !== 200) return undefined;
        const body: unknown = await r.json();
        return typeof body === "object" && body !== null && "mode" in body ? true : undefined;
      });
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : e}\n--- app log ---\n${await appLog(name)}`);
    }
  }

  /** The tail of the app's supervisor log (an SSE stream; read briefly, then abort). */
  async function appLog(name: string): Promise<string> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2_000);
    let text = "";
    try {
      const res = await api(`/console/api/projects/${name}/logs`, { signal: ctl.signal });
      const decoder = new TextDecoder();
      const reader = res.body?.getReader();
      for (let r = await reader?.read(); r && !r.done; r = await reader?.read()) text += decoder.decode(r.value);
    } catch {
      // aborted: the stream never ends on its own
    } finally {
      clearTimeout(timer);
    }
    const lines = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => {
        try {
          return String(JSON.parse(l.slice(6)).text);
        } catch {
          return l;
        }
      });
    return lines.slice(-60).join("\n");
  }

  async function stopApp(name: string): Promise<void> {
    await api(`/console/api/projects/${name}/stop`, { method: "POST" });
    await waitFor(`${name} to stop`, async () => {
      const r = await fetch(`http://127.0.0.1:${uiPorts.get(name)}/agentic/mode`).catch(() => undefined);
      return r === undefined ? true : undefined;
    });
  }

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "nwf-gateway-e2e-"));
    gatewayPort = await freePort();
    for (const c of cases) await makeProject(c);
    mkdirSync(join(root, "data"));
    mkdirSync(join(root, "extensions"));
    // The app must not inherit credentials, an engine address/auth, a database, a mode override or
    // any other app config from the runner (see gatewayEnv).
    gateway = spawn(GATEWAY_BIN ?? "", [], {
      env: gatewayEnv(process.env, {
        PORT: String(gatewayPort),
        NANOBPMN_PROJECTS_DIR: join(root, "projects"),
        NANOBPMN_DATA_DIR: join(root, "data"),
        NANOBPMN_EXTENSIONS_DIR: join(root, "extensions"),
        NANOBPMN_METRICS: "off",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (b: Buffer) => {
      gatewayLog = (gatewayLog + b.toString()).slice(-20_000);
    };
    gateway.stdout?.on("data", collect);
    gateway.stderr?.on("data", collect);
    await waitFor("the gateway to listen", async () => ((await api("/console/api/projects")).ok ? true : undefined));
  });

  after(async () => {
    for (const c of cases) await api(`/console/api/projects/${c.name}/stop`, { method: "POST" }).catch(() => undefined);
    gateway?.kill("SIGTERM");
    if (process.env.NWF_GATEWAY_E2E_KEEP !== "1") rmSync(root, { recursive: true, force: true });
  });

  test("SECURE manifest + app reporting secure: the right token connects, a wrong one gets 4401", async () => {
    const name = "wf-secure";
    await runApp(name);
    try {
      assert.deepEqual(await directMode(name), { status: 200, body: JSON.stringify({ mode: "secure" }) });

      const good = await remoteUpgrade(gatewayPort, name, SECRET);
      assert.deepEqual(good, { opened: true, closeCode: null, closeReason: "" }, gatewayLog);

      const bad = await remoteUpgrade(gatewayPort, name, "not-the-secret");
      assert.ok("opened" in bad, `the gateway must pass a SECURE upgrade through: ${JSON.stringify(bad)}`);
      assert.equal(bad.closeCode, 4401, "the app itself rejects the wrong identity token");

      // Both upgrades reached the real app, each stamped with the gateway's PROXIED_HEADER.
      const seen = recordedUpgrades(name).filter((u) => u.url.startsWith("/agentic"));
      assert.equal(seen.length, 2, JSON.stringify(seen));
      for (const u of seen) assert.ok(PROXIED_HEADER in u.headers, `upgrade without ${PROXIED_HEADER}: ${JSON.stringify(u)}`);

      // The forwarded header means the app never treats the proxy as a local caller: the loopback-only
      // probe, reached through the proxy, is refused by the app itself.
      const proxied = await api(`/console/app-view/${name}/agentic/mode`);
      assert.equal(proxied.status, 403);
      assert.deepEqual(await proxied.json(), { error: "loopback only" });
    } finally {
      await stopApp(name);
    }
  });

  const refused: Array<[string, string, { status: number; body: string }]> = [
    ["wf-local", "runtime override to LOCAL (no secret)", { status: 200, body: JSON.stringify({ mode: "local" }) }],
    ["wf-off", "channel disabled (NANO_AGENTIC=off)", { status: 200, body: JSON.stringify({ mode: "local" }) }],
    ["wf-nomode", "no /agentic/mode endpoint", { status: 404, body: "not found" }],
  ];
  for (const [name, label, mode] of refused) {
    test(`SECURE manifest but ${label}: the gateway answers 403`, async () => {
      await runApp(name);
      try {
        assert.deepEqual(await directMode(name), mode);
        assert.deepEqual(await remoteUpgrade(gatewayPort, name, SECRET), { status: 403 }, gatewayLog);
        assert.deepEqual(
          recordedUpgrades(name).filter((u) => u.url.startsWith("/agentic")),
          [],
          "a refused upgrade must never reach the app",
        );
      } finally {
        await stopApp(name);
      }
    });
  }
});
