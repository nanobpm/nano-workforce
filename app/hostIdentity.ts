// Per-host identity for hostMemory telemetry ingest (issue #1833).
//
// The fleet-wide hook secret only proves "a worker of this fleet". To stop one host reporting as
// another, each host's supervisor claims a per-host key ONCE ({@link issueHostKey}, operation
// `issueHostKey`) and presents it on every ingest (`x-host-key`). The app keeps only the key's SHA-256;
// {@link authenticateHostKey} maps a presented key back to the ONE host it was issued to, and ingest
// rejects every sample whose `host` differs (app/hostMemory.ts).
//
// Trust on first claim: a host that already holds a key cannot be claimed again (409) until an operator
// revokes it ({@link revokeHostKey}, `npm run host-key:revoke`), so a spoofer holding the shared secret
// cannot take over an enrolled host's identity.
import { createHash, randomBytes } from "node:crypto";
import type { SqliteDb } from "@nanobpm/agentic/presence";

/** The header a supervisor presents its per-host key in. */
export const HOST_KEY_HEADER = "x-host-key";

const hashKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

export type IssueHostKeyResult = { ok: true; key: string } | { ok: false; reason: "already-issued" };

/** Issue `host`'s key, or refuse when it already holds one. The plaintext key is returned once. */
export function issueHostKey(db: SqliteDb, host: string, nowMs: number): IssueHostKeyResult {
  if (db.all("SELECT 1 FROM host_identity_keys WHERE host = ?", [host]).length > 0) return { ok: false, reason: "already-issued" };
  const key = randomBytes(32).toString("base64url");
  db.run("INSERT INTO host_identity_keys (host, key_hash, issued_at) VALUES (?, ?, ?)", [host, hashKey(key), new Date(nowMs).toISOString()]);
  return { ok: true, key };
}

/** The host a presented key was issued to, or null for a missing/unknown key. */
export function authenticateHostKey(db: SqliteDb, key: string | null | undefined): string | null {
  if (!key) return null;
  // Looked up by hash: the key is 256 random bits, so the stored digest leaks nothing usable.
  return db.all<{ host: string }>("SELECT host FROM host_identity_keys WHERE key_hash = ?", [hashKey(key)])[0]?.host ?? null;
}

/** The ONE revoke statement (shared with scripts/revoke-host-key.ts, which runs on a raw node:sqlite DB). */
export const REVOKE_HOST_KEY_SQL = "DELETE FROM host_identity_keys WHERE host = ?";

/** Revoke `host`'s key so its supervisor can claim a new one. Returns whether a key was removed. */
export function revokeHostKey(db: SqliteDb, host: string): boolean {
  return db.run(REVOKE_HOST_KEY_SQL, [host]).changes > 0;
}
