// A minimal in-memory SqliteDb over the presence, capacity and host-memory migrations (issue #1824).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import { type HostMemoryIngestResult, ingestHostMemorySamples } from "../app/hostMemory.ts";

export function hostMemoryDb(enrolledHosts: readonly string[] = ["worker-1"]): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  for (const m of ["023_agentic_presence.sql", "173_capacity_samples.sql", "275_host_memory_samples.sql", "278_host_identity_keys.sql"]) {
    raw.exec(readFileSync(new URL(`../db/migrations/${m}`, import.meta.url), "utf8"));
  }
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  for (const host of enrolledHosts) {
    db.run(
      "INSERT INTO agentic_presence (instance, connection_id, identity, host, registered_at, last_seen) VALUES (?, 'c', 'id', ?, '2026-12-21T00:00:00.000Z', 0)",
      [`w-${host}`, host],
    );
  }
  return db as unknown as SqliteDb;
}

/** Test seam: ingest a multi-host batch as each host's own authenticated supervisor would — one
 * `ingestHostMemorySamples` call per host, authenticated as that host (issue #1833). Sums the results;
 * rejection indexes are mapped back to the original batch positions. */
export function ingestPerHost(db: SqliteDb, records: readonly unknown[], nowMs: number): HostMemoryIngestResult {
  const byHost = new Map<string, number[]>();
  records.forEach((r, i) => {
    const h = r && typeof r === "object" ? String(Reflect.get(r, "host")) : "";
    byHost.set(h, [...(byHost.get(h) ?? []), i]);
  });
  const out: HostMemoryIngestResult = { accepted: 0, duplicates: 0, rejected: [] };
  for (const [host, idx] of byHost) {
    const r = ingestHostMemorySamples(db, idx.map((i) => records[i]), nowMs, host);
    out.accepted += r.accepted;
    out.duplicates += r.duplicates;
    for (const x of r.rejected) out.rejected.push({ index: idx[x.index] ?? -1, error: x.error });
  }
  out.rejected.sort((a, b) => a.index - b.index);
  return out;
}
