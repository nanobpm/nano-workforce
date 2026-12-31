// Unit tests for the durable worker-attribution store (app/agentic/correlation-store.ts, #485).
//   - drift guard: migrations 078 + 086 + 314 reproduce AGENTIC_CORRELATION_SCHEMA_SQL's effective schema;
//   - record/get/byStream round-trips, including the optional (nullable) engine-context columns;
//   - byElementInstance read axis (#544) and its per-occupancy uniqueness;
//   - upsert semantics (re-recording a jobKey is last-write-wins).
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SqliteDb } from "@nanobpm/agentic/transcript";
import { assert, assertEquals } from "#test-assert";
import { composeStreamId } from "@nanobpm/agentic/emit";
import { AGENTIC_CORRELATION_SCHEMA_SQL, AgenticCorrelationStore } from "./correlation-store.ts";

/** The instance-scoped transcript stream id a job's terminal is stored under (issue #738). The
 *  worker instance is fixed here — `byStream` only recovers the jobKey (the stream part) from it. */
const st = (jobKey: string): string => composeStreamId("worker-A", jobKey);

const HERE = dirname(fileURLToPath(import.meta.url));

function memoryDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  return {
    exec: (sql) => raw.exec(sql),
    run: (sql, params = []) => raw.prepare(sql).run(...params),
    all: <T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] =>
      raw.prepare(sql).all(...params) as T[],
  };
}

/**
 * The effective schema of `agentic_correlation` as SQLite reports it: the ordered column list
 * (name/type/nullability/default/pk) plus the set of indexes (name + normalised definition). This is
 * derivation-over-duplication: comparing the *observed* schema rather than raw DDL text means the
 * migration path and the canonical DDL are pinned to each other regardless of formatting, so the two
 * cannot silently drift even though (post expand-and-contract) they are no longer byte-identical text.
 */
function effectiveSchema(db: DatabaseSync): string {
  const columns = db
    .prepare("PRAGMA table_info(agentic_correlation)")
    .all()
    .map((c) => {
      const col = c as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };
      return `${col.name}|${col.type}|${col.notnull}|${col.dflt_value ?? ""}|${col.pk}`;
    })
    .join("\n");
  const indexes = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agentic_correlation' ORDER BY name",
    )
    .all()
    .map((i) => {
      const idx = i as { name: string; sql: string | null };
      return `${idx.name}|${(idx.sql ?? "").trim().replace(/\s+/g, " ")}`;
    })
    .join("\n");
  return `COLUMNS\n${columns}\nINDEXES\n${indexes}`;
}

test("drift guard: migrations 078 + 086 + 314 reproduce AGENTIC_CORRELATION_SCHEMA_SQL's effective schema", async () => {
  const migrationsDir = join(HERE, "..", "..", "db", "migrations");
  const base = await readFile(join(migrationsDir, "078_agentic_correlation.sql"), "utf8");
  const expand = await readFile(join(migrationsDir, "086_agentic_correlation_element_instance.sql"), "utf8");

  const placed = await readFile(join(migrationsDir, "314_agentic_correlation_instance_placed.sql"), "utf8");

  const migrated = new DatabaseSync(":memory:");
  migrated.exec(base);
  migrated.exec(expand);
  migrated.exec(placed);

  const canonical = new DatabaseSync(":memory:");
  canonical.exec(AGENTIC_CORRELATION_SCHEMA_SQL);

  assertEquals(
    effectiveSchema(migrated),
    effectiveSchema(canonical),
    "migrations 078 + 086 + 314 drifted from AGENTIC_CORRELATION_SCHEMA_SQL",
  );
  // The #544 column and its index are present in both paths.
  assert(effectiveSchema(canonical).includes("element_instance_key"), "canonical DDL has element_instance_key");
  assert(
    effectiveSchema(canonical).includes("ix_agentic_correlation_element_instance"),
    "canonical DDL indexes element_instance_key",
  );
  migrated.close();
  canonical.close();
});

test("record + get round-trips full attribution, and byStream decodes the jobKey", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  store.record({
    jobKey: "job-1",
    stream: st("job-1"),
    instance: "worker-A",
    identity: "leaf:token",
    host: "engine.example.com",
    processInstanceKey: "pi-9",
    bpmnProcessId: "pr-flow",
    elementId: "agent",
    planKey: "owner/repo#142",
    linkedAt: "2026-08-23T00:00:00.000Z",
    completedAt: "2026-08-23T00:05:00.000Z",
  });

  const got = store.get("job-1");
  assertEquals(got?.instance, "worker-A");
  assertEquals(got?.identity, "leaf:token");
  assertEquals(got?.host, "engine.example.com");
  assertEquals(got?.processInstanceKey, "pi-9");
  assertEquals(got?.planKey, "owner/repo#142");
  assertEquals(got?.completedAt, "2026-08-23T00:05:00.000Z");
  // The same row is reachable from the stream id.
  assertEquals(store.byStream(st("job-1"))?.instance, "worker-A");
});

test("byElementInstance keys per-occupancy, distinguishing a looping/retried activity's iterations", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  // Two runs of the SAME static element (`agent`) in the same process instance — a loop / retry —
  // occupy DISTINCT element instances. Keyed on element_id they'd be indistinguishable; keyed on the
  // element-instance key each resolves to its own attribution (the whole point of #544).
  store.record({
    jobKey: "job-iter-1",
    stream: st("job-iter-1"),
    instance: "worker-A",
    processInstanceKey: "pi-9",
    elementId: "agent",
    elementInstanceKey: "ei-100",
    completedAt: "2026-08-23T00:05:00.000Z",
  });
  store.record({
    jobKey: "job-iter-2",
    stream: st("job-iter-2"),
    instance: "worker-A",
    processInstanceKey: "pi-9",
    elementId: "agent",
    elementInstanceKey: "ei-200",
    completedAt: "2026-08-23T00:10:00.000Z",
  });

  assertEquals(store.get("job-iter-1")?.elementInstanceKey, "ei-100");
  const first = store.byElementInstance("ei-100");
  assertEquals(first.length, 1);
  assertEquals(first[0].jobKey, "job-iter-1");
  const second = store.byElementInstance("ei-200");
  assertEquals(second.length, 1);
  assertEquals(second[0].jobKey, "job-iter-2");
  assertEquals(store.byElementInstance("ei-nope").length, 0);
  assertEquals(store.byElementInstance("").length, 0);
});

test("optional context columns are omitted (not null) when unknown", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  store.record({
    jobKey: "job-2",
    stream: st("job-2"),
    instance: "worker-B",
    completedAt: "2026-08-23T01:00:00.000Z",
  });
  const got = store.get("job-2");
  assertEquals(got?.instance, "worker-B");
  assert(!("processInstanceKey" in (got ?? {})), "unknown context is omitted, never a null key");
  assert(!("identity" in (got ?? {})), "unknown identity is omitted");
});

test("record is an upsert: re-recording a jobKey is last-write-wins", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  const base = { jobKey: "job-3", stream: st("job-3"), completedAt: "2026-08-23T02:00:00.000Z" };
  store.record({ ...base, instance: "worker-C" });
  store.record({ ...base, instance: "worker-C", host: "second.local", completedAt: "2026-08-23T02:10:00.000Z" });
  const got = store.get("job-3");
  assertEquals(got?.host, "second.local");
  assertEquals(got?.completedAt, "2026-08-23T02:10:00.000Z");
});

test("record preserves an existing element_instance_key when a later re-record omits it (monotonic)", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  const base = { jobKey: "job-4", stream: st("job-4"), completedAt: "2026-08-23T02:00:00.000Z" };
  // The durable backfill path (or a first record that carried the resolved key).
  store.record({ ...base, instance: "worker-D", elementInstanceKey: "ei-777" });
  // A later best-effort re-record that does NOT know the key must not wipe it back to NULL.
  store.record({ ...base, instance: "worker-D", host: "later.local" });
  const got = store.get("job-4");
  assertEquals(got?.host, "later.local");
  assertEquals(got?.elementInstanceKey, "ei-777");
  // setPlacement backfill then a bare re-record likewise survives.
  store.record({ jobKey: "job-5", stream: st("job-5"), completedAt: "2026-08-23T03:00:00.000Z", instance: "worker-E" });
  store.setPlacement("job-5", { elementInstanceKey: "ei-888" });
  store.record({ jobKey: "job-5", stream: st("job-5"), completedAt: "2026-08-23T03:05:00.000Z", instance: "worker-E" });
  assertEquals(store.get("job-5")?.elementInstanceKey, "ei-888");
});

test("#948 setPlacement backfills the process instance + element onto a row recorded before resolution landed", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  // Completion won the race: the row was recorded with no engine context (a bare relay link).
  store.record({ jobKey: "job-6", stream: st("job-6"), completedAt: "2026-08-23T04:00:00.000Z", instance: "worker-F" });
  store.setPlacement("job-6", { elementInstanceKey: "ei-6", processInstanceKey: "pi-child", elementId: "implement" });
  const got = store.get("job-6");
  assertEquals(got?.processInstanceKey, "pi-child");
  assertEquals(got?.elementId, "implement");
  assertEquals(got?.elementInstanceKey, "ei-6");
  // A partial backfill never clears a field it does not carry.
  store.setPlacement("job-6", { elementInstanceKey: "ei-6" });
  assertEquals(store.get("job-6")?.processInstanceKey, "pi-child");
  // A later bare re-record does not wipe the backfilled placement either.
  store.record({ jobKey: "job-6", stream: st("job-6"), completedAt: "2026-08-23T04:05:00.000Z", instance: "worker-F" });
  assertEquals(store.get("job-6")?.processInstanceKey, "pi-child");
  assertEquals(store.get("job-6")?.elementId, "implement");
});

test("get is undefined for an unknown jobKey and byStream undefined for a non-job stream", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  assertEquals(store.get("nope"), undefined);
  assertEquals(store.byStream("worker-A"), undefined);
  assertEquals(store.get(""), undefined);
});

test("elementInstanceKeysByInstance: this worker's placed keys, distinct, newest first, bounded", () => {
  const store = new AgenticCorrelationStore(memoryDb());
  const add = (jobKey: string, minute: number, elementInstanceKey?: string, instance = "worker-A") =>
    store.record({
      jobKey,
      stream: st(jobKey),
      instance,
      completedAt: `2026-08-23T00:0${minute}:00.000Z`,
      ...(elementInstanceKey !== undefined ? { elementInstanceKey } : {}),
    });
  add("j1", 1, "ei-retried");
  add("j2", 2, "ei-b");
  add("j3", 3, "ei-retried"); // a retry of the same occupancy: listed once, at its newest completion
  add("j4", 4); // placement never resolved
  add("j5", 5, "");
  add("j6", 6, "ei-b", "worker-B"); // another worker's newer run of the same occupancy must not hide it
  add("j7", 2, "ei-tie"); // same completion time as j2: the job key breaks the tie
  assertEquals(store.elementInstanceKeysByInstance("worker-A", 10), ["ei-retried", "ei-tie", "ei-b"]);
  assertEquals(store.elementInstanceKeysByInstance("worker-A", 2), ["ei-retried", "ei-tie"]);
  assertEquals(store.elementInstanceKeysByInstance("worker-B", 10), ["ei-b"]);
  assertEquals(store.elementInstanceKeysByInstance("nobody", 10), []);
  assertEquals(store.elementInstanceKeysByInstance("", 10), []);
});

test("elementInstanceKeysByInstance walks its index in order instead of loading and sorting the worker's history", () => {
  const raw = memoryDb();
  let plan: string[] = [];
  const store = new AgenticCorrelationStore({
    ...raw,
    all: <T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] => {
      plan = raw.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params).map((r) => r.detail);
      return raw.all<T>(sql, params);
    },
  });
  store.elementInstanceKeysByInstance("worker-A", 200);
  assert(plan.some((d) => d.includes("ix_agentic_correlation_instance_placed (instance=?")), plan.join("; "));
  assert(plan.some((d) => d.includes("ix_agentic_correlation_element_instance (element_instance_key=?")), plan.join("; "));
  assert(!plan.some((d) => d.includes("TEMP B-TREE") || d.startsWith("SCAN")), plan.join("; "));
});
