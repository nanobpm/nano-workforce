// Per-host identity for hostMemory telemetry ingest (issue #1833).
//
// The fleet-wide hook secret only proves "a worker of this fleet". To stop one host reporting as
// another, an OPERATOR provisions each host's key on the app host ({@link issueHostKey}, via
// `npm run host-key:issue`) and installs it in that host's supervisor config; the supervisor presents it
// on every ingest (`x-host-key`). There is deliberately NO worker-authenticated issuing endpoint: any
// self-service claim would be authorised by the shared fleet secret alone, so a holder of that secret
// could take over a host identity — which defeats per-host keys.
//
// The app keeps only the key's SHA-256; {@link authenticateHostKey} maps a presented key back to the ONE
// host it was issued to, and ingest rejects every sample whose `host` differs (app/hostMemory.ts).
// Rotation is an explicit operator act (`--rotate` replaces the key); {@link revokeHostKey}
// (`npm run host-key:revoke`) removes it.
import { createHash, randomBytes } from "node:crypto";
import { isHostToken } from "./hostMemory.ts";

/** The header a supervisor presents its per-host key in. */
export const HOST_KEY_HEADER = "x-host-key";

/**
 * The narrow DB surface key management needs: the app's `SqliteDb` satisfies it, and so does a thin
 * adapter over a raw `node:sqlite` handle (scripts/host-key.ts), with no cast on either side.
 */
export interface HostKeyDb {
  all(sql: string, params: string[]): unknown[];
  run(sql: string, params: string[]): { changes: number | bigint };
}

const hashKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

export type IssueHostKeyResult = { ok: true; key: string; rotated: boolean } | { ok: false; reason: "invalid-host" | "already-issued" };

/**
 * Provision `host`'s key (operator-only: `npm run host-key:issue`). Refuses a host that already holds a
 * key unless `rotate` is set, so a mistyped re-run cannot silently cut a live supervisor off. The
 * plaintext key is returned once; only its hash is stored.
 */
export function issueHostKey(db: HostKeyDb, host: string, nowMs: number, opts: { rotate?: boolean } = {}): IssueHostKeyResult {
  if (!isHostToken(host)) return { ok: false, reason: "invalid-host" };
  const held = db.all("SELECT 1 FROM host_identity_keys WHERE host = ?", [host]).length > 0;
  if (held && !opts.rotate) return { ok: false, reason: "already-issued" };
  const key = randomBytes(32).toString("base64url");
  const params = [host, hashKey(key), new Date(nowMs).toISOString()];
  if (!opts.rotate) {
    // Non-rotating issue must never replace a key: a concurrent issuer that raced past the SELECT
    // above inserts nothing here, so it reports `already-issued` instead of silently cutting off the
    // key the other issuer just printed.
    const changes = db.run("INSERT INTO host_identity_keys (host, key_hash, issued_at) VALUES (?, ?, ?) ON CONFLICT(host) DO NOTHING", params).changes;
    if (Number(changes) === 0) return { ok: false, reason: "already-issued" };
    return { ok: true, key, rotated: false };
  }
  db.run(
    "INSERT INTO host_identity_keys (host, key_hash, issued_at) VALUES (?, ?, ?) ON CONFLICT(host) DO UPDATE SET key_hash = excluded.key_hash, issued_at = excluded.issued_at",
    params,
  );
  return { ok: true, key, rotated: held };
}

/** The host a presented key was issued to, or null for a missing/unknown key. */
export function authenticateHostKey(db: HostKeyDb, key: string | null | undefined): string | null {
  if (!key) return null;
  // Looked up by hash: the key is 256 random bits, so the stored digest leaks nothing usable.
  const row = db.all("SELECT host FROM host_identity_keys WHERE key_hash = ?", [hashKey(key)])[0];
  const host: unknown = row && typeof row === "object" ? Reflect.get(row, "host") : null;
  return typeof host === "string" ? host : null;
}

/** Revoke `host`'s key: its samples are refused until an operator issues a new one. */
export function revokeHostKey(db: HostKeyDb, host: string): boolean {
  return Number(db.run("DELETE FROM host_identity_keys WHERE host = ?", [host]).changes) > 0;
}
