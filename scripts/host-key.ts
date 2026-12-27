// host-key — operator provisioning of hostMemory per-host identity keys (issue #1833).
//
// Usage (on the app host, against the app's SQLite DB):
//   npm run host-key:issue  -- <path-to-sqlite.db> <host> [--rotate]
//   npm run host-key:revoke -- <path-to-sqlite.db> <host>
//
// `issue` prints the new key ONCE on stdout (only its hash is stored); install it in that host's
// supervisor config. It refuses a host that already holds a key unless `--rotate` is given, which
// replaces the key (the old one stops working at once). `revoke` removes a host's key.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type HostKeyDb, issueHostKey, revokeHostKey } from "../app/hostIdentity.ts";

const USAGE = "usage: host-key.ts issue <path-to-sqlite.db> <host> [--rotate] | host-key.ts revoke <path-to-sqlite.db> <host>";

function fail(msg: string): never {
  console.error(msg);
  process.exit(2);
}

const args = process.argv.slice(2);
const rotate = args.includes("--rotate");
const [cmd, dbPath, host, ...rest] = args.filter((a) => a !== "--rotate");
if ((cmd !== "issue" && cmd !== "revoke") || !dbPath || !host || rest.length > 0 || (rotate && cmd !== "issue")) fail(USAGE);
if (!existsSync(dbPath)) fail(`host-key: ${dbPath} — no such file. Pass the path to the existing install's SQLite DB.`);

const raw = new DatabaseSync(dbPath);
const db: HostKeyDb = {
  run: (sql, params) => raw.prepare(sql).run(...params),
  all: (sql, params) => raw.prepare(sql).all(...params),
};
let error: string | null = null;
try {
  if (cmd === "revoke") {
    console.error(revokeHostKey(db, host) ? `host-key: revoked the key of ${host}.` : `host-key: ${host} holds no key.`);
  } else {
    const r = issueHostKey(db, host, Date.now(), { rotate });
    if (r.ok) {
      console.error(`host-key: ${r.rotated ? "rotated" : "issued"} the key of ${host}. Install it in that host's supervisor config; it is not shown again.`);
      console.log(r.key);
    } else {
      error =
        r.reason === "invalid-host"
          ? `host-key: ${host} is not a host name token (letters, digits, ., _, -).`
          : `host-key: ${host} already holds a key; pass --rotate to replace it.`;
    }
  }
} finally {
  raw.close();
}
if (error) fail(error);
