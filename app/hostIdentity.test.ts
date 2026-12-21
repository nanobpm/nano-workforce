// Per-host identity keys for hostMemory ingest (issue #1833).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { hostMemoryDb } from "../test/hostMemoryDb.ts";
import { authenticateHostKey, issueHostKey, revokeHostKey } from "./hostIdentity.ts";

const NOW = Date.parse("2026-12-21T08:00:00.000Z");

test("an issued key authenticates as its host only; the app stores only its hash", () => {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  const a = issueHostKey(db, "worker-1", NOW);
  const b = issueHostKey(db, "worker-2", NOW);
  assert(a.ok && b.ok);
  assert(a.key !== b.key);
  assertEquals(authenticateHostKey(db, a.key), "worker-1");
  assertEquals(authenticateHostKey(db, b.key), "worker-2");
  assertEquals(authenticateHostKey(db, "forged"), null);
  assertEquals(authenticateHostKey(db, ""), null);
  assertEquals(authenticateHostKey(db, null), null);
  const stored = db.all<{ key_hash: string }>("SELECT key_hash FROM host_identity_keys").map((r) => r.key_hash);
  assert(!stored.includes(a.key) && !stored.includes(b.key));
});

test("issuing refuses an invalid host and an already-keyed host unless rotating", () => {
  const db = hostMemoryDb(["worker-1"]);
  assertEquals(issueHostKey(db, "bad host/x", NOW), { ok: false, reason: "invalid-host" });
  assertEquals(issueHostKey(db, "", NOW), { ok: false, reason: "invalid-host" });
  const first = issueHostKey(db, "worker-1", NOW);
  assert(first.ok && !first.rotated);
  assertEquals(issueHostKey(db, "worker-1", NOW), { ok: false, reason: "already-issued" });
  assertEquals(authenticateHostKey(db, first.key), "worker-1");
  const rotated = issueHostKey(db, "worker-1", NOW, { rotate: true });
  assert(rotated.ok && rotated.rotated && rotated.key !== first.key);
  assertEquals(authenticateHostKey(db, first.key), null);
  assertEquals(authenticateHostKey(db, rotated.key), "worker-1");
});

test("a revoked key no longer authenticates; the host can be re-provisioned", () => {
  const db = hostMemoryDb(["worker-1"]);
  const first = issueHostKey(db, "worker-1", NOW);
  assert(first.ok);
  assertEquals(revokeHostKey(db, "worker-1"), true);
  assertEquals(authenticateHostKey(db, first.key), null);
  assertEquals(revokeHostKey(db, "worker-1"), false);
  const again = issueHostKey(db, "worker-1", NOW);
  assert(again.ok);
  assertEquals(authenticateHostKey(db, again.key), "worker-1");
});

test("a concurrent non-rotating issue never replaces a key another issuer just printed", () => {
  const db = hostMemoryDb(["worker-1"]);
  const first = issueHostKey(db, "worker-1", NOW);
  assert(first.ok);
  // A racing issuer whose existence check ran before the first insert landed: it sees no row.
  const stale = { all: (sql: string, params: string[]) => (sql.includes("SELECT 1") ? [] : db.all(sql, params)), run: (sql: string, params: string[]) => db.run(sql, params) };
  assertEquals(issueHostKey(stale, "worker-1", NOW), { ok: false, reason: "already-issued" });
  assertEquals(authenticateHostKey(db, first.key), "worker-1");
});
