import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler from "./worker.ts";

// In-memory DataLayer.table shim backing `plan_trial_merges` for the audit helper.
function fakeApp() {
  const rows: any[] = [];
  let nextId = 1;
  const table = {
    async find(q: Record<string, unknown>) {
      return rows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v));
    },
    async insert(row: Record<string, unknown>) {
      const id = nextId++;
      rows.push({ id, ...row });
      return id;
    },
    async update(id: number, patch: Record<string, unknown>) {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, patch);
    },
  };
  return { data: { table: (_n: string, _k: string) => table }, log: noopLog() };
}

// Red/green: task-local nulls do not clear process scope, so every per-attempt agent output the
// gate reads (verdict, coverage and baseline) must be cleared on the way out. Otherwise a rerun
// that omits `result` or `failing` reuses the previous attempt's and can skip escalation.
for (const result of ["suite-failed", "clean"]) {
  test(`record-trial-merge clears every per-attempt agent output (${result})`, async () => {
    const out: any = await handler({
      jobKey: "1",
      processInstanceKey: "2",
      variables: {
        planKey: "o/r#1",
        trialMergeWave: 1,
        result,
        failing: ["build"],
        regressed: [],
        inherited: ["build"],
        inheritedHeads: ["o/r#1"],
      },
    } as any, fakeApp() as any);
    for (const k of ["result", "failing", "regressed", "inherited", "inheritedHeads"]) {
      assertEquals(k in out && out[k] === null, true, `${k} must be cleared`);
    }
  });
}

async function run(vars: Record<string, unknown>) {
  const app = fakeApp();
  const out: any = await handler({
    jobKey: "1",
    processInstanceKey: "2",
    variables: { planKey: "o/r#1", trialMergeWave: 1, result: "suite-failed", ...vars },
  } as any, app as any);
  const rows = await app.data.table("plan_trial_merges", "id").find({ plan_key: "o/r#1" });
  return { out, row: rows[0] };
}

test("record-trial-merge proceeds on an inherited-only failure and stores the audit resolved", async () => {
  const { out, row } = await run({ failing: ["build"], regressed: [], inherited: ["build"], inheritedHeads: ["o/r#1"] });
  assertEquals(out.trialMergeRed, false);
  assertEquals(row.resolved, 1);
});

for (const [name, vars] of [
  ["a regression", { failing: ["build", "e2e"], regressed: ["e2e"], inherited: ["build"], inheritedHeads: ["o/r#1"] }],
  ["an absent regressed list", { failing: ["build"], inherited: ["build"], inheritedHeads: ["o/r#1"] }],
  ["a missing verdict", { result: undefined, failing: ["build"], regressed: [], inherited: ["build"], inheritedHeads: ["o/r#1"] }],
  ["an invalid verdict", { result: "green-ish", failing: ["build"], regressed: [], inherited: ["build"], inheritedHeads: ["o/r#1"] }],
  ["a non-string failing entry", { failing: [{ name: "build" }], regressed: [], inherited: ["build"], inheritedHeads: ["o/r#1"] }],
] as const) {
  test(`record-trial-merge escalates on ${name}`, async () => {
    const { out, row } = await run(vars as Record<string, unknown>);
    assertEquals(out.trialMergeRed, true);
    assertEquals(row.resolved === 1, false);
  });
}

test("record-trial-merge audit summary names regressions and inherited failures", async () => {
  const { out, row } = await run({ failing: ["build", "e2e"], regressed: ["e2e"], inherited: ["build"], inheritedHeads: ["o/r#1"] });
  assertEquals(out.trialMergeRed, true);
  for (const s of ['Failing: ["e2e"]', '"check":"build"', '"heads":"o/r#1"']) {
    assertEquals(String(row.summary).includes(s), true, `summary must include ${s}`);
  }
});

test("record-trial-merge escalation names regressed, unclassified and inherited checks", async () => {
  const { out, row } = await run({
    failing: ["e2e", "lint", "build"],
    regressed: ["e2e"],
    inherited: ["build"],
    inheritedHeads: ["o/r#1"],
  });
  assertEquals(out.trialMergeRed, true);
  for (const text of [String(out.question), String(row.summary)]) {
    for (const s of ['Failing: ["e2e"]', 'Unclassified (treat as regressions): ["lint"]', '"check":"build"']) {
      assertEquals(text.includes(s), true, `must include ${s}`);
    }
    assertEquals(text.indexOf("e2e") < text.indexOf("lint") && text.indexOf("lint") < text.indexOf('"check":"build"'), true);
  }
});

const diagnosed = {
  failing: ["build"],
  regressed: ["build"],
  inherited: [],
  inheritedHeads: [],
  remediation: "build-order",
  remediationTarget: "o/r#1",
  waveOpenHeads: [{ repo: "o/r", prNumber: 1 }, { repo: "o/r", prNumber: 2 }],
};

test("record-trial-merge auto-fixes a diagnosed failure and clears the diagnosis", async () => {
  const { out } = await run(diagnosed);
  assertEquals([out.trialMergeRed, out.trialMergeAutoFix, out.trialFixWave, out.trialFixTarget], [true, true, 1, "o/r#1"]);
  assertEquals([out.remediation, out.remediationTarget], [null, null]);
});

for (const [name, vars] of [
  ["an undiagnosed failure", { remediation: undefined }],
  ["an agent SLA timeout", { agentSlaJobType: "senior:trial-merge" }],
  ["an invalid verdict", { result: "green-ish" }],
] as const) {
  test(`record-trial-merge asks the human without a fix attempt on ${name}`, async () => {
    const { out } = await run({ ...diagnosed, ...vars });
    assertEquals([out.trialMergeRed, out.trialMergeAutoFix], [true, false]);
  });
}

test("record-trial-merge asks the human when the rerun after a fix is still red, naming the fix", async () => {
  const { out, row } = await run({ ...diagnosed, trialFixWave: 1, trialFixSummary: "Automatic fix was pushed" });
  assertEquals(out.trialMergeAutoFix, false);
  assertEquals(String(row.summary).includes("Automatic fix was pushed"), true);
  assertEquals(String(out.question).includes("Automatic fix was pushed"), true);
});
