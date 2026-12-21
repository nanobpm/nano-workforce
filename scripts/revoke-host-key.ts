// revoke-host-key — operator recovery for a host's per-host identity key (issue #1833).
//
// Usage:
//   node --experimental-strip-types scripts/revoke-host-key.ts <path-to-sqlite.db> <host>
//
// Removes the host's key so its supervisor can claim a fresh one (`issueHostKey`), e.g. after the
// supervisor lost its stored key or a host was rebuilt. Until it re-claims, the host's samples are refused.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { REVOKE_HOST_KEY_SQL } from "../app/hostIdentity.ts";

const [dbPath, host] = process.argv.slice(2);
if (!dbPath || !host) {
  console.error("usage: node --experimental-strip-types scripts/revoke-host-key.ts <path-to-sqlite.db> <host>");
  process.exit(2);
}
if (!existsSync(dbPath)) {
  console.error(`revoke-host-key: ${dbPath} — no such file. Pass the path to the existing install's SQLite DB.`);
  process.exit(2);
}
const raw = new DatabaseSync(dbPath);
try {
  const removed = Number(raw.prepare(REVOKE_HOST_KEY_SQL).run(host).changes) > 0;
  console.log(removed ? `revoke-host-key: revoked the key of ${host}.` : `revoke-host-key: ${host} holds no key.`);
} finally {
  raw.close();
}
