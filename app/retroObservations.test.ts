import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { mapRole, MAX_OBSERVATIONS, parseProcessObservations, recordRetroObservations } from "./retroObservations.ts";

test("parse: absent / malformed input degrades to []", () => {
  for (const raw of [undefined, null, 3, "not json", "{}", { observation: "x" }]) {
    assertEquals(parseProcessObservations(raw), []);
  }
});

test("parse: drops items without observation text; keeps valid ones", () => {
  const got = parseProcessObservations([null, "x", { role: "defect" }, { observation: "  ok  " }]);
  assertEquals(got.length, 1);
  assertEquals(got[0], {
    observation: "ok", role: "note", classHint: null, scope: {}, evidence: [],
    candidateAction: null, confidence: null, origin: "agent-retro",
  });
});

test("parse: accepts a JSON string and forces origin agent-retro", () => {
  const got = parseProcessObservations(JSON.stringify([{ observation: "o", origin: "measured", confidence: "1.7" }]));
  assertEquals(got[0].origin, "agent-retro");
  assertEquals(got[0].confidence, 1);
});

test("parse: preserves scalar scope dims, drops non-scalar ones", () => {
  const got = parseProcessObservations([{ observation: "o", scope: { wave: 0, actor: "planner", nested: { a: 1 }, flag: true } }]);
  assertEquals(got[0].scope, { wave: 0, actor: "planner", flag: true });
});

test("parse: evidence accepts strings, objects and a lone string", () => {
  assertEquals(parseProcessObservations([{ observation: "o", evidence: ["a", { row: 1 }, 2, ""] }])[0].evidence, ["a", '{"row":1}']);
  assertEquals(parseProcessObservations([{ observation: "o", evidence: "one" }])[0].evidence, ["one"]);
});

test("parse: caps the feed", () => {
  const many = Array.from({ length: MAX_OBSERVATIONS + 5 }, (_, i) => ({ observation: `o${i}` }));
  assertEquals(parseProcessObservations(many).length, MAX_OBSERVATIONS);
});

test("mapRole: closed enum passes through; hints map; unknown → note", () => {
  assertEquals(mapRole("Constraint"), "constraint");
  assertEquals(mapRole("bogus", "contention"), "constraint");
  assertEquals(mapRole(undefined, "defect"), "defect");
  assertEquals(mapRole(undefined, "redundant-recompute"), "note");
  assertEquals(mapRole("handoff"), "handoff");
});

function fakeData() {
  const rows: any[] = [];
  const t = {
    async find(where: any) { return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)); },
    async insert(row: any) {
      if (rows.some((r) => r.observation_key === row.observation_key)) {
        throw Object.assign(new Error("UNIQUE constraint failed"), { code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
      }
      rows.push({ ...row });
    },
    async update(id: string, patch: any) { Object.assign(rows.find((r) => r.observation_key === id), patch); },
    async delete(id: string) { rows.splice(rows.findIndex((r) => r.observation_key === id), 1); },
  };
  return { rows, data: { table: () => t } as any };
}

test("record: idempotent on retry and drops stale higher-index rows", async () => {
  const { rows, data } = fakeData();
  const obs = parseProcessObservations([{ observation: "a" }, { observation: "b" }]);
  await recordRetroObservations(data, "o/r#1", obs);
  await recordRetroObservations(data, "o/r#1", obs);
  assertEquals(rows.length, 2);
  await recordRetroObservations(data, "o/r#1", parseProcessObservations([{ observation: "a2" }]));
  assertEquals(rows.map((r) => [r.observation_key, r.observation]), [["o/r#1#0", "a2"]]);
});

test("record: overlapping deliveries for one plan both complete (PK race is idempotent)", async () => {
  // A uniqueness-enforcing store whose find() yields before returning, so two overlapping calls both
  // observe an empty set and race to insert the same primary key.
  const rows: any[] = [];
  const t = {
    async find(where: any) {
      const snap = rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      await new Promise((r) => setTimeout(r, 5));
      return snap;
    },
    async insert(row: any) {
      if (rows.some((r) => r.observation_key === row.observation_key)) {
        throw Object.assign(new Error("UNIQUE constraint failed: plan_retro_observations.observation_key"), {
          code: "SQLITE_CONSTRAINT_PRIMARYKEY",
        });
      }
      rows.push({ ...row });
    },
    async update(id: string, patch: any) { Object.assign(rows.find((r) => r.observation_key === id), patch); },
    async delete(id: string) { const i = rows.findIndex((r) => r.observation_key === id); if (i >= 0) rows.splice(i, 1); },
  };
  const data = { table: () => t } as any;
  const obs = parseProcessObservations([{ observation: "a" }, { observation: "b" }]);
  await Promise.all([recordRetroObservations(data, "o/r#1", obs), recordRetroObservations(data, "o/r#1", obs)]);
  assertEquals(rows.map((r) => r.observation_key).sort(), ["o/r#1#0", "o/r#1#1"]);
});

test("record: a non-unique insert failure (e.g. FOREIGN KEY) propagates", async () => {
  const t = {
    async find() { return []; },
    async insert() { throw Object.assign(new Error("FOREIGN KEY constraint failed"), { code: "SQLITE_CONSTRAINT_FOREIGNKEY" }); },
    async update() { throw new Error("must not update"); },
    async delete() {},
  };
  let threw = false;
  try {
    await recordRetroObservations({ table: () => t } as any, "o/r#1", parseProcessObservations([{ observation: "a" }]));
  } catch { threw = true; }
  assertEquals(threw, true);
});

test("parse: blank/whitespace confidence strings stay null, not 0", () => {
  for (const c of ["", "   ", "\t\n"]) {
    const got = parseProcessObservations([{ observation: "o", confidence: c }]);
    assertEquals(got[0].confidence, null);
  }
  assertEquals(parseProcessObservations([{ observation: "o", confidence: "0" }])[0].confidence, 0);
});

test("contract: ProcessObservation is registered in the contract registry (issue #1485)", async () => {
  const { TYPE_CONTRACTS, allContracts } = await import("./contracts.ts");
  const c = TYPE_CONTRACTS.ProcessObservation;
  assertEquals(c.module, "app/retroObservations.ts");
  assertEquals(c.owner, "app/retroObservations.ts");
  assertEquals(
    allContracts().some((x) => x.name === "ProcessObservation"),
    true,
  );
});
