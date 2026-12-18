import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdversarialPassRow, makeHandler } from "./worker.ts";

type Row = Record<string, unknown>;

function fakeApp(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = { adversarial_passes: [], agent_job_attempts: [], ...seed };
  const data = {
    table: (name: string) => ({
      find: async (where: Row) =>
        (tables[name] ?? []).filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
      insert: async (row: Row) => {
        (tables[name] ??= []).push(row);
      },
    }),
  };
  return { app: { data } as never, tables };
}

let nextKey = 1000;
const job = (variables: Row, processInstanceKey = "42", key: string = String(nextKey++)) =>
  ({ jobKey: key, variables, processInstanceKey }) as never;
const NOW = new Date("2026-12-17T10:00:00.000Z");

test("adversarial-triage: publishes only blocking findings, posts one minor note, records metrics", async () => {
  const notes: [string, number, string][] = [];
  const handler = makeHandler({
    postNote: async (r, n, b) => {
      notes.push([r, n, b]);
      return true;
    },
    now: () => NOW,
  });
  const { app, tables } = fakeApp({
    agent_job_attempts: [
      { job_key: "1", process_instance_key: "42", job_type: "senior:adversarial-review", activated_at: "2026-12-17T09:59:30.000Z" },
    ],
  });
  const out = await handler(
    job({
      prKey: "o/r#7",
      repo: "o/r",
      prNumber: 7,
      round: 2,
      advPass: 1,
      adversarialFindings: "src/a.ts:1: data loss on retry (blocking)\nsrc/b.ts:2: nit (minor)\napp/x.gen.ts:3: bypass (blocking)",
    }),
    app,
  );
  assert.deepEqual(out, { adversarialFindings: "src/a.ts:1: data loss on retry (blocking)", adversarialMinorCount: 1 });
  assert.equal(notes.length, 1);
  assert.equal(notes[0][1], 7);
  assert.match(notes[0][2], /src\/b\.ts:2: nit/);
  const row = tables.adversarial_passes[0] as unknown as AdversarialPassRow;
  assert.equal(row.round, 2);
  assert.equal(row.pass, 1);
  assert.equal(row.findings_blocking, 1);
  assert.equal(row.findings_minor, 1);
  assert.equal(row.findings_generated, 1);
  assert.equal(row.duration_ms, 30_000);
});

test("adversarial-triage: a retried job neither double-records nor re-posts", async () => {
  let posts = 0;
  const handler = makeHandler({
    postNote: async () => {
      posts++;
      return true;
    },
    now: () => NOW,
  });
  const { app, tables } = fakeApp();
  const vars = { prKey: "o/r#7", repo: "o/r", prNumber: 7, round: 1, advPass: 1, adversarialFindings: "a.ts:1: x (minor)" };
  await handler(job(vars, "42", "7001"), app);
  const second = await handler(job(vars, "42", "7001"), app);
  assert.deepEqual(second, { adversarialFindings: "", adversarialMinorCount: 1 });
  assert.equal(tables.adversarial_passes.length, 1);
  assert.equal(posts, 1);
});

test("adversarial-triage: a clean pass records a zero row and posts nothing; a failing post never throws", async () => {
  const handler = makeHandler({
    postNote: async () => {
      throw new Error("boom");
    },
    now: () => NOW,
  });
  const { app, tables } = fakeApp();
  const clean = await handler(job({ prKey: "o/r#7", round: 1, advPass: 1, adversarialFindings: "" }), app);
  assert.deepEqual(clean, { adversarialFindings: "", adversarialMinorCount: 0 });
  assert.equal(tables.adversarial_passes[0]?.findings_blocking, 0);
  assert.equal(tables.adversarial_passes[0]?.duration_ms, null);
  const minor = await handler(job({ prKey: "o/r#7", round: 1, advPass: 2, adversarialMinor: "a.ts:1: y" }), app);
  assert.equal(minor.adversarialMinorCount, 1);
});

test("adversarial-triage: a same-round re-entry (husk retry reset advPass) is a NEW pass, not a retry", async () => {
  let posts = 0;
  const handler = makeHandler({
    postNote: async () => {
      posts++;
      return true;
    },
    now: () => NOW,
  });
  const { app, tables } = fakeApp();
  const vars = { prKey: "o/r#7", repo: "o/r", prNumber: 7, round: 1, advPass: 1, adversarialFindings: "a.ts:1: x (minor)" };
  await handler(job(vars, "42", "8001"), app);
  await handler(job(vars, "42", "8002"), app);
  assert.equal(tables.adversarial_passes.length, 2);
  assert.equal(posts, 2);
});

test("adversarial-triage: an earlier pass's activation is never attributed to the current pass", async () => {
  const handler = makeHandler({ postNote: async () => true, now: () => NOW });
  const { app, tables } = fakeApp({
    agent_job_attempts: [
      { job_key: "a1", process_instance_key: "42", job_type: "senior:adversarial-review", activated_at: "2026-12-17T09:00:00.000Z" },
    ],
  });
  await handler(job({ prKey: "o/r#7", round: 1, advPass: 1, adversarialFindings: "" }), app);
  assert.equal(tables.adversarial_passes[0]?.adversarial_job_key, "a1");
  // The second pass's activation was never observed: a1 is the newest but already attributed.
  await handler(job({ prKey: "o/r#7", round: 2, advPass: 1, adversarialFindings: "" }), app);
  assert.equal(tables.adversarial_passes[1]?.duration_ms, null);
  assert.equal(tables.adversarial_passes[1]?.adversarial_job_key, null);
});
