// Issue #1382: real signal times (`occurred_at`), outage windows, signal-fingerprint coverage per issue
// and the mechanical fix check (regression reopen / verified close).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import type { AgentHistoryRecord, DataLayer, EngineClient } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  buildDigest,
  acquireLease,
  addOutage,
  captureFrictionFromJob,
  checkFixes,
  collectFriction,
  extractRunSignals,
  type FrictionConfig,
  type FrictionGithub,
  type FrictionIssue,
  fileFindings,
  fingerprintMarker,
  formatOccurred,
  inOutage,
  issuesCoveringSignals,
  markFailed,
  markFixed,
  normaliseMessage,
  observedSignalCounts,
  parseFindings,
  recordFiled,
  recordIssueSignals,
  replayAndRelease,
  replayFailedFilings,
  sweepMarker,
  signalTimeRange,
} from "./friction.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const CONFIG: FrictionConfig = { repo: "acme/friction", minOccurrences: 1, minRuns: 1, digestMaxChars: 24000, leaseMs: 3_600_000, verifyRuns: 3 };
const HELD = () => true;

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-friction-fix-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

function rec(key: string, role: string, text: string, producedAt?: string, toolCalls: { toolName: string; arguments: unknown }[] = []): AgentHistoryRecord {
  return {
    historyItemKey: key,
    agentInstanceKey: "A1",
    loopIteration: 0,
    role,
    content: [{ type: "text", text }],
    toolCalls,
    commitStatus: "COMMITTED",
    producedAt,
  } as unknown as AgentHistoryRecord;
}

function githubStub(issues: FrictionIssue[] = []) {
  const calls: string[] = [];
  const bodies: string[] = [];
  // Issue state per number (default: open); reopen/close keep it current.
  const states = new Map<number, { state: string; stateReason: string | null }>();
  const comments: { id: number; issue: number; body: string }[] = [];
  const github: FrictionGithub = {
    getIssue: async (_r, n) => ({ number: n, url: "", title: "", body: "", ...(states.get(n) ?? { state: "open", stateReason: null }) }),
    listOpenIssues: async () => issues,
    listIssuesPage: async () => ({ issues, more: false }),
    listIssuesSincePage: async () => ({ issues: [], more: false }),
    reopen: async (_r, n) => {
      states.set(n, { state: "open", stateReason: "reopened" });
      calls.push(`reopen:${n}`);
    },
    close: async (_r, n) => {
      states.set(n, { state: "closed", stateReason: "completed" });
      calls.push(`close:${n}`);
    },
    updateIssueBody: async () => {},
    createIssue: async (_r, i) => {
      calls.push("create");
      bodies.push(i.body);
      return { number: 50, url: "https://github.com/acme/friction/issues/50" };
    },
    comment: async (_r, n, body) => {
      calls.push(`comment:${n}`);
      bodies.push(body);
      comments.push({ id: comments.length + 1, issue: n, body });
      return { url: "" };
    },
    listComments: async (_r, n) => comments.filter((c) => c.issue === n).map(({ id, body }) => ({ id, body })),
    updateComment: async (_r, id, body) => {
      calls.push(`update-comment:${id}`);
      const c = comments.find((x) => x.id === id);
      if (c) c.body = body;
    },
  };
  return { github, calls, bodies, states, comments };
}

async function insertSignal(data: DataLayer, id: string, fp: string, occurredAt: string | null, sweepKey = "S1", runKey = `pi:${id}`): Promise<void> {
  await data
    .open()
    .exec("INSERT INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES (?, ?, 'tool_error', ?, ?, ?, 'x', '2026-02-01T00:00:00.000Z', ?)", [
      id,
      sweepKey,
      runKey,
      `https://example.com/run/${id}`,
      fp,
      occurredAt,
    ]);
}

/** Record `runs` distinct agent runs first seen at `at` and started at `startedAt` (default: `at`);
 *  re-recording a key is a no-op, as in collect. */
async function insertRuns(data: DataLayer, key: string, at: string, runs: number, startedAt: string | null = at): Promise<void> {
  for (let i = 0; i < runs; i++) {
    await data.open().exec("INSERT OR IGNORE INTO friction_run_log (run_key, first_seen_at, started_at) VALUES (?, ?, ?)", [`${key}-${i}`, at, startedAt]);
  }
}

// ── occurred_at per source ─────────────────────────────────────────────────────────────────────

test("transcript signals carry their record's producedAt; a repeated command its last occurrence", () => {
  const bash = { toolName: "bash", arguments: { command: "npm test" } };
  const ex = extractRunSignals("A1", null, [
    rec("h1", "TOOL_RESULT", "fatal: not a git repository", "2026-12-17T03:42:00Z"),
    rec("h2", "ASSISTANT", "a", "2026-12-17T03:43:00Z", [bash]),
    rec("h3", "ASSISTANT", "b", "2026-12-17T03:47:00Z", [bash]),
    rec("h4", "ASSISTANT", "c", "2026-12-17T03:45:00Z", [bash]),
    rec("h5", "TOOL_RESULT", "Error: boom"),
  ]);
  const by = (k: string) => ex.signals.filter((s) => s.kind === k).map((s) => s.occurredAt);
  assertEquals(by("tool_error"), ["2026-12-17T03:42:00.000Z", null]);
  assertEquals(by("repeated_command"), ["2026-12-17T03:47:00.000Z"]);
});

test("a repeated command re-read unchanged keeps its id; repeating it again later is a new signal", () => {
  const bash = { toolName: "bash", arguments: { command: "npm test" } };
  const first = [rec("h1", "ASSISTANT", "a", "2026-12-17T03:43:00Z", [bash]), rec("h2", "ASSISTANT", "b", "2026-12-17T03:44:00Z", [bash]), rec("h3", "ASSISTANT", "c", "2026-12-17T03:45:00Z", [bash])];
  const id = (recs: AgentHistoryRecord[]) => extractRunSignals("A1", null, recs).signals.find((s) => s.kind === "repeated_command")?.id;
  assertEquals(id(first), id([...first]));
  const later = id([...first, rec("h4", "ASSISTANT", "d", "2026-12-17T09:00:00Z", [bash])]);
  assert(later !== undefined && later !== id(first), String(later));
});

test("collect persists occurred_at for self-reports, timed-out jobs, escalations; null for incidents and failed jobs", async () => {
  await withData(async (data) => {
    await captureFrictionFromJob(data, { processInstanceKey: "P1", jobKey: "J", variables: { friction: [{ what: "docs wrong", surface: "AGENTS.md" }] } }, new Date("2026-01-01T10:00:00.000Z"));
    await data
      .open()
      .exec("INSERT INTO feature_escalations (feature_key, question, created_at) VALUES ('o/r#1', 'why?', '2026-01-01T11:00:00.000Z')");
    const engine = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async ({ filter }: { filter?: { state?: string } } = {}) => ({
        items:
          filter?.state === "TIMED_OUT"
            ? [{ jobKey: "JT", type: "senior:x", processInstanceKey: "P2", deadline: "2026-01-01T09:00:00Z" }]
            : [{ jobKey: "JF", type: "senior:y", processInstanceKey: "P3" }],
        page: {},
      }),
      searchIncidentsPage: async ({ filter }: { filter?: { state?: string } } = {}) => ({ items: filter?.state === "ACTIVE" ? [{ incidentKey: "I1", processInstanceKey: "P4", errorMessage: "x", state: "ACTIVE" }] : [], page: {} }),
    } as never;
    await collectFriction({ data, engine, sweepKey: "S1", now: new Date("2026-01-02T00:00:00.000Z"), config: CONFIG, baseUrl: "http://h" });
    const rows = new Map(data.source().db.all<{ id: string; occurred_at: string | null }>("SELECT id, occurred_at FROM friction_signals").map((r) => [r.id, r.occurred_at]));
    assertEquals(rows.get("failed_job:JT"), "2026-01-01T09:00:00.000Z");
    assertEquals(rows.get("failed_job:JF"), null);
    assertEquals(rows.get("incident:I1"), null);
    const self = [...rows.entries()].find(([k]) => k.startsWith("self_reported:"));
    assertEquals(self?.[1], "2026-01-01T10:00:00.000Z");
    const esc = [...rows.entries()].find(([k]) => k.startsWith("escalation:"));
    assertEquals(esc?.[1], "2026-01-01T11:00:00.000Z");
  });
});

// ── Outage windows ─────────────────────────────────────────────────────────────────────────────

test("signals inside an outage window are kept but excluded from counts and time ranges", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp", "2026-12-17T03:10:00.000Z");
    await insertSignal(data, "b", "fp", "2026-12-17T03:50:00.000Z");
    await insertSignal(data, "c", "fp", "2026-12-17T05:00:00.000Z");
    await insertSignal(data, "d", "fp", null);
    assertEquals(observedSignalCounts(data, "S1", ["fp"]).occurrences, 4);
    const o = await addOutage(data, { start: "2026-12-17T03:02:00Z", end: "2026-12-17T04:22:00Z", reason: "engine outage" });
    assert(typeof o !== "string", JSON.stringify(o));
    assertEquals(observedSignalCounts(data, "S1", ["fp"]), { occurrences: 2, runs: 2 });
    assertEquals(signalTimeRange(data, "S1", ["fp"]), { first: "2026-12-17T05:00:00.000Z", last: "2026-12-17T05:00:00.000Z" });
    assertEquals(data.source().db.all("SELECT id FROM friction_signals").length, 4, "outage signals stay persisted");
    assert(inOutage("2026-12-17T04:00:00Z", [{ start_at: "2026-12-17T03:02:00.000Z", end_at: "2026-12-17T04:22:00.000Z" }]));
    assertEquals(typeof (await addOutage(data, { start: "2026-12-17T05:00:00Z", end: "2026-12-17T04:00:00Z", reason: "x" })), "string");
  });
});

test("a recurrence made only of outage signals posts no comment and reopens nothing", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp", "2026-12-17T03:10:00.000Z");
    await addOutage(data, { start: "2026-12-17T03:00:00Z", end: "2026-12-17T04:00:00Z", reason: "outage" });
    const closed = [{ number: 9, url: "u", title: "t", body: fingerprintMarker("slug"), state: "closed", stateReason: "completed" }];
    const { github, calls } = githubStub(closed);
    const { findings } = parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }]);
    await fileFindings({ github, config: CONFIG, window: { start: "a", end: "b" }, observed: (f) => observedSignalCounts(data, "S1", f), leaseHeld: HELD, evidenceLinks: () => [] }, findings);
    assertEquals(calls, []);
  });
});

test("an outage-only collection is a noop (no analyst), also on replay; the signals stay stored", async () => {
  await withData(async (data) => {
    await addOutage(data, { start: "2026-01-01T00:00:00Z", end: "2026-01-02T00:00:00Z", reason: "outage" });
    const engine = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async ({ filter }: { filter?: { state?: string } } = {}) => ({
        items: filter?.state === "TIMED_OUT" ? [{ jobKey: "JT", type: "senior:x", processInstanceKey: "P2", deadline: "2026-01-01T09:00:00Z" }] : [],
        page: {},
      }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const deps = { data, engine, sweepKey: "S1", now: new Date("2026-01-02T00:00:00.000Z"), config: CONFIG, baseUrl: "http://h" };
    const first = await collectFriction(deps);
    assertEquals(first.status, "noop");
    assertEquals(first.digest, "");
    assertEquals(data.source().db.all("SELECT id FROM friction_signals").length, 1, "outage signals are kept for audit");
    assertEquals((await collectFriction(deps)).status, "noop", "replay agrees");
  });
});

test("recordIssueSignals with a holder writes coverage only while that holder's lease is live", async () => {
  await withData(async (data) => {
    const now = new Date("2026-01-02T00:00:00.000Z");
    await data
      .open()
      .exec("INSERT INTO friction_sweep_lock (id, holder, expires_at, acquired_at, updated_at) VALUES ('sweep', 'S1', ?, ?, ?)", [
        "2026-01-02T01:00:00.000Z",
        now.toISOString(),
        now.toISOString(),
      ]);
    await assertRejects(() => recordIssueSignals(data, CONFIG.repo, 9, ["fp"], now, "OTHER"));
    await assertRejects(() => recordIssueSignals(data, CONFIG.repo, 9, ["fp"], new Date("2026-01-02T02:00:00.000Z"), "S1"));
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp"]), [], "a superseded or expired holder writes nothing");
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"], now, "S1");
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp"]), [9]);
  });
});

test("a create that outlives lease loss still records its coverage, so a reworded successor finding recurs instead of duplicating", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp1", "2026-12-17T03:42:00.000Z");
    await insertSignal(data, "b", "fp1", "2026-12-17T03:48:00.000Z");
    const t0 = new Date("2026-01-02T00:00:00.000Z");
    await data
      .open()
      .exec("INSERT INTO friction_sweep_lock (id, holder, expires_at, acquired_at, updated_at) VALUES ('sweep', 'S1', ?, ?, ?)", [
        "2026-01-02T01:00:00.000Z",
        t0.toISOString(),
        t0.toISOString(),
      ]);
    // S1 checks the lease, then its createIssue commits on GitHub while a successor S2 takes over.
    const { github } = githubStub();
    const slow: FrictionGithub = {
      ...github,
      createIssue: async (r, i) => {
        const made = await github.createIssue(r, i);
        await data.open().exec("UPDATE friction_sweep_lock SET holder = 'S2' WHERE id = 'sweep'");
        return made;
      },
    };
    const base = {
      config: CONFIG,
      window: { start: "W0", end: "W1" },
      observed: (f: readonly string[]) => observedSignalCounts(data, "S1", f),
      evidenceLinks: () => [],
      issuesForSignals: (f: readonly string[]) => issuesCoveringSignals(data, CONFIG.repo, f),
    };
    const first = parseFindings([{ fingerprint: "slug-a", title: "T", occurrences: 2, runs: 2, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp1"] }]).findings;
    await fileFindings(
      { ...base, github: slow, leaseHeld: HELD, recordIssueSignals: (n, f, created) => recordIssueSignals(data, CONFIG.repo, n, f, t0, created ? undefined : "S1") },
      first,
    );
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp1"]), [50], "the committed issue keeps its coverage after lease loss");
    // The successor files the same signals under a reworded slug: it must recur on #50, not create.
    const open = [{ number: 50, url: "https://github.com/acme/friction/issues/50", title: "T", body: fingerprintMarker("slug-a"), state: "open" }];
    const two = githubStub(open);
    const res = await fileFindings(
      { ...base, github: two.github, leaseHeld: HELD, recordIssueSignals: (n, f, created) => recordIssueSignals(data, CONFIG.repo, n, f, t0, created ? undefined : "S2") },
      parseFindings([{ fingerprint: "slug-b", title: "T2", occurrences: 2, runs: 2, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp1"] }]).findings,
    );
    assertEquals(two.calls, ["comment:50"]);
    assertEquals(res.created.length, 0);
  });
});

test("recordIssueSignals reads its clock inside the queued transaction, not before the queue wait", async () => {
  await withData(async (data) => {
    const now = new Date("2026-01-02T00:00:00.000Z");
    await data
      .open()
      .exec("INSERT INTO friction_sweep_lock (id, holder, expires_at, acquired_at, updated_at) VALUES ('sweep', 'S1', ?, ?, ?)", [
        "2026-01-02T01:00:00.000Z",
        now.toISOString(),
        now.toISOString(),
      ]);
    // Captured-before-queue would see `now` (live); the in-callback read sees the lease already expired.
    let calls = 0;
    const clock = () => {
      calls++;
      return new Date("2026-01-02T02:00:00.000Z");
    };
    await assertRejects(() => recordIssueSignals(data, CONFIG.repo, 9, ["fp"], clock, "S1"));
    assertEquals(calls > 0, true, "the clock is read in the critical section");
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp"]), [], "a lease that expired while queued writes nothing");
  });
});

test("fileFindings rechecks the lease before recording coverage on a fixed-issue match", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp", "2026-12-17T05:00:00.000Z");
    const open = [{ number: 9, url: "u", title: "t", body: fingerprintMarker("slug"), state: "open", stateReason: null }];
    const { github } = githubStub(open);
    const { findings } = parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }]);
    let recorded = 0;
    await assertRejects(() =>
      fileFindings(
        {
          github,
          config: CONFIG,
          window: { start: "a", end: "b" },
          observed: (f) => observedSignalCounts(data, "S1", f),
          leaseHeld: () => false,
          evidenceLinks: () => [],
          recordIssueSignals: async () => {
            recorded++;
          },
          hasFix: () => true,
        },
        findings,
      ),
    );
    assertEquals(recorded, 0);
  });
});

// ── Real times in bodies, coverage persisted, overlap matching ─────────────────────────────────

test("issue bodies print the real time range and the covered fingerprints are persisted and matched", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp1", "2026-12-17T03:42:00.000Z");
    await insertSignal(data, "b", "fp1", "2026-12-17T03:48:00.000Z");
    const { github, bodies } = githubStub();
    const deps = {
      github,
      config: CONFIG,
      window: { start: "W0", end: "W1" },
      observed: (f: readonly string[]) => observedSignalCounts(data, "S1", f),
      leaseHeld: HELD,
      evidenceLinks: () => [],
      occurredRange: (f: readonly string[]) => signalTimeRange(data, "S1", f),
      issuesForSignals: (f: readonly string[]) => issuesCoveringSignals(data, CONFIG.repo, f),
      recordIssueSignals: (n: number, f: readonly string[]) => recordIssueSignals(data, CONFIG.repo, n, f),
    };
    const one = parseFindings([{ fingerprint: "slug-a", title: "T", occurrences: 2, runs: 2, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp1"] }]).findings;
    await fileFindings(deps, one);
    assert(bodies[0]?.includes("occurred 2026-12-17 03:42–03:48Z (sweep window W0 → W1)"), bodies[0] ?? "");
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp1"]), [50]);
    // A later finding with a DIFFERENT slug but overlapping signals is a recurrence on issue 50.
    const open = [{ number: 50, url: "https://github.com/acme/friction/issues/50", title: "T", body: fingerprintMarker("slug-a"), state: "open" }];
    const two = githubStub(open);
    const res = await fileFindings({ ...deps, github: two.github }, parseFindings([{ fingerprint: "slug-b", title: "T2", occurrences: 2, runs: 2, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp1"] }]).findings);
    assertEquals(two.calls, ["comment:50"]);
    assertEquals(res.created.length, 0);
    assert(two.bodies[0]?.startsWith("Seen again: 2 occurrence(s) across 2 run(s), occurred 2026-12-17 03:42–03:48Z"), two.bodies[0] ?? "");
  });
});

test("formatOccurred renders same-day ranges compactly and multi-day ranges in full", () => {
  assertEquals(formatOccurred({ first: "2026-12-17T03:42:10.000Z", last: "2026-12-17T03:42:50.000Z" }), "2026-12-17 03:42Z");
  assertEquals(formatOccurred({ first: "2026-12-16T23:00:00.000Z", last: "2026-12-17T01:00:00.000Z" }), "2026-12-16 23:00Z – 2026-12-17 01:00Z");
  assertEquals(formatOccurred(null), null);
});

// ── Fix checks ─────────────────────────────────────────────────────────────────────────────────

test("signals older than the deploy time never reopen a fixed issue (no recurrence comment either)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "old", "fp", "2026-12-17T05:00:00.000Z");
    const closed = [{ number: 9, url: "u", title: "t", body: fingerprintMarker("slug"), state: "closed", stateReason: "completed" }];
    const { github, calls } = githubStub(closed);
    await fileFindings(
      {
        github,
        config: CONFIG,
        window: { start: "a", end: "b" },
        observed: (f) => observedSignalCounts(data, "S1", f),
        leaseHeld: HELD,
        evidenceLinks: () => [],
        hasFix: () => true,
      },
      parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }]).findings,
    );
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T07:00:00Z") });
    assertEquals(calls, []);
    assertEquals(res.pending, [9]);
  });
});

test("a covered signal after the deploy time reopens the issue with the occurrences as evidence", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "old", "fp", "2026-12-17T05:00:00.000Z");
    await insertSignal(data, "new", "fp", "2026-12-17T08:15:00.000Z");
    // A post-deploy signal inside an outage window does not count.
    await insertSignal(data, "outage", "fp", "2026-12-17T09:30:00.000Z");
    await addOutage(data, { start: "2026-12-17T09:00:00Z", end: "2026-12-17T10:00:00Z", reason: "engine outage" });
    const { github, calls, bodies, states } = githubStub();
    states.set(9, { state: "closed", stateReason: "completed" });
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") });
    assertEquals(res.regressed, [9]);
    assertEquals(calls, ["comment:9", "reopen:9"]);
    assert(bodies[0]?.includes("1 occurrence(s) across 1 run(s) since v1.2.0"), bodies[0] ?? "");
    assert(bodies[0]?.includes("https://example.com/run/new"), bodies[0] ?? "");
    assert(!bodies[0]?.includes("run/old"), bodies[0] ?? "");
    // Judged once: a later sweep doesn't repeat it.
    const again = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T13:00:00Z") });
    assertEquals(again, { regressed: [], verified: [], pending: [] });
  });
});

test("after N clean runs since the deploy the issue gets a verified comment and is closed", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "before", "2026-12-17T00:00:00.000Z", 10);
    await insertRuns(data, "after1", "2026-12-17T06:05:00.000Z", 2);
    // Runs swept AFTER the deploy but STARTED before it ran the old code: they never count.
    await insertRuns(data, "straddle", "2026-12-17T06:10:00.000Z", 5, "2026-12-17T05:59:00.000Z");
    // A run with an unknown start never counts either.
    await insertRuns(data, "nostart", "2026-12-17T06:10:00.000Z", 5, null);
    // Re-reading the same ongoing runs never adds to the budget.
    await insertRuns(data, "after1", "2026-12-17T06:30:00.000Z", 2);
    const { github, calls, bodies } = githubStub();
    const first = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T07:00:00Z") });
    assertEquals(first.pending, [9]);
    assertEquals(calls, []);
    await insertRuns(data, "after2", "2026-12-17T18:00:00.000Z", 1);
    const second = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T19:00:00Z") });
    assertEquals(second.verified, [9]);
    assertEquals(calls, ["comment:9", "close:9"]);
    assert(bodies[0]?.startsWith("verified: 0 occurrences across 3 runs since v1.2.0 deployed"), bodies[0] ?? "");
  });
});

test("clean-run verification waits while the latest sweep's listing was truncated (stale run-log may hide an updated run)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T06:05:00.000Z", 5);
    const sweep = (key: string, end: string, truncated: number | null) =>
      data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, created_at, updated_at, listing_truncated) VALUES (?, ?, ?, 'noop', 0, 0, ?, ?, ?)", [
          key,
          end,
          end,
          end,
          end,
          truncated,
        ]);
    await sweep("s1", "2026-12-17T07:00:00.000Z", 1);
    const { github, calls } = githubStub();
    const held = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T07:00:00Z") });
    assertEquals(held.pending, [9]);
    assertEquals(calls, []);
    await sweep("s2", "2026-12-17T08:00:00.000Z", null);
    const done = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(done.verified, [9]);
  });
});

test("a lag skip after the deploy restarts the clean-run baseline at the gap's end (#2030 review)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    // Clean runs ledgered before the gap: an unread recurrence may sit in the skipped range.
    await insertRuns(data, "pre", "2026-12-17T06:05:00.000Z", 5);
    await data
      .open()
      .exec(
        "INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, created_at, updated_at, skipped_from, skipped_to) VALUES ('s1', ?, ?, 'noop', 0, 0, ?, ?, ?, ?)",
        ["2026-12-18T00:00:00.000Z", "2026-12-20T00:00:00.000Z", "2026-12-20T00:00:00.000Z", "2026-12-20T00:00:00.000Z", "2026-12-17T07:00:00.000Z", "2026-12-18T00:00:00.000Z"],
      );
    const { github, calls } = githubStub();
    const held = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-20T00:00:00Z") });
    assertEquals(held.pending, [9]);
    assertEquals(calls, []);
    await insertRuns(data, "post", "2026-12-18T01:00:00.000Z", 3);
    const done = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-20T01:00:00Z") });
    assertEquals(done.verified, [9]);
  });
});

test("a verified fix is still watched: a later covered signal reopens it, and it is never re-verified", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    assertEquals((await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") })).verified, [9]);
    assertEquals((await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T09:00:00Z") })).verified, []);
    await insertSignal(data, "late", "fp", "2026-12-17T10:00:00.000Z");
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T11:00:00Z") });
    assertEquals(res.regressed, [9]);
    assertEquals(calls, ["comment:9", "close:9", "comment:9", "reopen:9"]);
  });
});

test("checkFixes rechecks the lease before every state change (reopen, close)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "new", "fp", "2026-12-17T08:00:00.000Z");
    // Lease is lost while the comment is in flight: no reopen follows.
    let held = true;
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (...a) => {
      await comment(...a);
      held = false;
    };
    await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: () => held, now: new Date() }).then(
      () => assert(false, "expected LeaseLostError"),
      () => {},
    );
    assertEquals(calls, ["comment:9"]);
  });
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    let held = true;
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (...a) => {
      await comment(...a);
      held = false;
    };
    await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: () => held, now: new Date() }).then(
      () => assert(false, "expected LeaseLostError"),
      () => {},
    );
    assertEquals(calls, ["comment:9"]);
  });
});

test("an issue created earlier in a batch is matched by a later finding with overlapping signals", async () => {
  await withData(async (data) => {
    await insertSignal(data, "s1", "fp", "2026-12-17T05:00:00.000Z");
    const { github, calls } = githubStub();
    const res = await fileFindings(
      {
        github,
        config: CONFIG,
        window: { start: "a", end: "b" },
        observed: (f) => observedSignalCounts(data, "S1", f),
        leaseHeld: HELD,
        evidenceLinks: () => [],
        issuesForSignals: (fps) => issuesCoveringSignals(data, CONFIG.repo, fps),
        recordIssueSignals: (n, fps) => recordIssueSignals(data, CONFIG.repo, n, fps),
      },
      parseFindings([
        { fingerprint: "slug-a", title: "A", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] },
        { fingerprint: "slug-b", title: "B", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] },
      ]).findings,
    );
    assertEquals(res.created.length, 1);
    assertEquals(calls, ["create", "comment:50"]);
  });
});

test("with a sweepKey, an overlapping finding on an issue this sweep created is not double-counted as created", async () => {
  await withData(async (data) => {
    await insertSignal(data, "s1", "fp", "2026-12-17T05:00:00.000Z");
    const { github } = githubStub();
    const res = await fileFindings(
      {
        github,
        config: CONFIG,
        window: { start: "a", end: "b" },
        observed: (f) => observedSignalCounts(data, "S1", f),
        leaseHeld: HELD,
        evidenceLinks: () => [],
        sweepKey: "S1",
        issuesForSignals: (fps) => issuesCoveringSignals(data, CONFIG.repo, fps),
        recordIssueSignals: (n, fps) => recordIssueSignals(data, CONFIG.repo, n, fps),
      },
      parseFindings([
        { fingerprint: "slug-a", title: "A", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] },
        { fingerprint: "slug-b", title: "B", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] },
      ]).findings,
    );
    assertEquals(res.created.length, 1);
  });
});

test("a re-mark during an in-flight check fences the stale verdict (no close, new revision stays pending)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (...a) => {
      const r = await comment(...a);
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v2", deployedAt: "2026-12-17T09:00:00Z" });
      return r;
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.verified, []);
    assertEquals(calls, ["comment:9"]);
    const row = data.source().db.all<{ status: string; version: string }>("SELECT status, version FROM friction_fixes WHERE issue_number = 9")[0];
    assertEquals({ status: row?.status, version: row?.version }, { status: "pending", version: "v2" });
  });
});

test("markFixed rejects an issue with no recorded signal coverage", async () => {
  await withData(async (data) => {
    const res = await markFixed(data, { repo: CONFIG.repo, issue: 7, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    assert(typeof res === "string" && res.includes("no recorded signal coverage"), String(res));
  });
});

test("markFixed validates its input", async () => {
  await withData(async (data) => {
    assertEquals(typeof (await markFixed(data, { repo: "", issue: 1, version: "v", deployedAt: "2026-01-01T00:00:00Z" })), "string");
    assertEquals(typeof (await markFixed(data, { repo: "o/r", issue: 0, version: "v", deployedAt: "2026-01-01T00:00:00Z" })), "string");
    assertEquals(typeof (await markFixed(data, { repo: "o/r", issue: 1, version: "v", deployedAt: "nope" })), "string");
  });
});

// ── Path normalisation ─────────────────────────────────────────────────────────────────────────

test("normaliseMessage collapses absolute paths so one error doesn't split by worktree", () => {
  const a = normaliseMessage("ENOENT: no such file or directory, open '/srv/runs/run-aaa/workspace/app/x.ts'");
  const b = normaliseMessage("ENOENT: no such file or directory, open '/srv/runs/run-bbb/workspace/app/x.ts'");
  assertEquals(a, b);
  const c = normaliseMessage("cannot find /opt/w1/repo/node_modules/foo");
  const d = normaliseMessage("cannot find /opt/w2/other/node_modules/foo");
  assertEquals(c, d);
  assert(c.includes("<path>"), c);
  // Temp and other absolute paths share ONE placeholder, so the same error groups together.
  assertEquals(normaliseMessage("cannot find /tmp/work/file"), normaliseMessage("cannot find /srv/work/file"));
  assert(normaliseMessage("see https://example.com/a/b").includes("https://example.com/a/b"));
});

test("a retried regression preserves the issue state it found (a human's not-planned close is never reopened)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "new", "fp", "2026-12-17T08:00:00.000Z");
    const { github, calls, states } = githubStub();
    states.set(9, { state: "closed", stateReason: "not_planned" });
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T09:00:00Z") });
    assertEquals(res.regressed, [9]);
    assertEquals(calls, ["comment:9"]);
    assertEquals(states.get(9), { state: "closed", stateReason: "not_planned" });
  });
});

test("verification eligibility is re-read before closing: a signal landing mid-check blocks the close", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (...a) => {
      const r = await comment(...a);
      await insertSignal(data, "late", "fp", "2026-12-17T08:30:00.000Z");
      return r;
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T09:00:00Z") });
    assertEquals(res.verified, []);
    assertEquals(calls, ["comment:9"]);
  });
});

test("a retried check never notifies twice for the same fix revision and event", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    // The first attempt dies after commenting, before the close.
    github.close = async () => {
      throw new Error("transient");
    };
    await assertRejects(() => checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") }));
    github.close = async (_r, n) => {
      calls.push(`close:${n}`);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:05:00Z") });
    assertEquals(res.verified, [9]);
    assertEquals(calls, ["comment:9", "close:9"]);
  });
});

test("checkFixes re-checks lease after the issue GET, before reopen/close", async () => {
  for (const kind of ["regressed", "verified"] as const) {
    await withData(async (data) => {
      await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
      if (kind === "regressed") await insertSignal(data, "new", "fp", "2026-12-17T08:00:00.000Z");
      else await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
      let held = true;
      const { github, calls, states } = githubStub();
      if (kind === "regressed") states.set(9, { state: "closed", stateReason: "completed" });
      const get = github.getIssue;
      github.getIssue = async (...a) => {
        const r = await get(...a);
        held = false;
        return r;
      };
      await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: () => held, now: new Date() }).then(
        () => assert(false, "expected LeaseLostError"),
        () => {},
      );
      assertEquals(calls, ["comment:9"]);
    });
  }
});

test("checkFixes skips a deleted issue (404/410) and keeps checking later fixes", async () => {
  await withData(async (data) => {
    for (const n of [7, 9]) {
      await recordIssueSignals(data, CONFIG.repo, n, [`fp${n}`]);
      await markFixed(data, { repo: CONFIG.repo, issue: n, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    }
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (r, n, b) => {
      if (n === 7) throw new Error("GitHub POST repos/acme/friction/issues/7/comments → 410");
      return comment(r, n, b);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date() });
    assertEquals(res.verified, [9]);
    assertEquals(calls, ["comment:9", "close:9"]);
    // A non-missing error still aborts.
    github.comment = async () => {
      throw new Error("GitHub POST x → 500");
    };
    await markFixed(data, { repo: CONFIG.repo, issue: 7, version: "v2", deployedAt: "2026-12-17T06:30:00Z" });
    await assertRejects(() => checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date() }));
  });
});

test("a recovered fix check updates its marked comment instead of posting a duplicate", async () => {
  for (const kind of ["regressed", "verified"] as const) {
    await withData(async (data) => {
      await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
      if (kind === "regressed") await insertSignal(data, "new", "fp", "2026-12-17T08:00:00.000Z");
      else await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
      const { github, calls, comments, states } = githubStub();
      if (kind === "regressed") states.set(9, { state: "closed", stateReason: "completed" });
      // Simulate a crash after the POST but before the ledger insert: the comment is on GitHub, the
      // notification ledger is empty.
      await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date() });
      await data.open().exec("DELETE FROM friction_fix_notifications");
      await data.open().exec("UPDATE friction_fixes SET status = 'pending'");
      if (kind === "regressed") states.set(9, { state: "closed", stateReason: "completed" });
      else states.set(9, { state: "open", stateReason: null });
      calls.length = 0;
      await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date() });
      assertEquals(comments.length, 1, "never a second comment for the same fix revision and event");
      assertEquals(calls[0], "update-comment:1");
      // A re-marked fix (new revision) is a new notification, not an edit of the old one.
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v2", deployedAt: "2026-12-17T06:30:00Z" });
      if (kind === "regressed") states.set(9, { state: "closed", stateReason: "completed" });
      await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date() });
      assertEquals(comments.length, 2);
    });
  }
});

test("normaliseMessage treats quoted temp and non-temp paths identically", () => {
  assertEquals(normaliseMessage("ENOENT: open '/tmp/work/file'"), normaliseMessage("ENOENT: open '/srv/work/file'"));
  assertEquals(normaliseMessage('ENOENT: open "/var/folders/x/file"'), normaliseMessage('ENOENT: open "/srv/work/file"'));
});

// ── Review follow-ups: coverage on the sweep-marker branch, replay uses the same filing deps ───

test("a replayed create (sweep marker already on the issue) still persists the issue's coverage", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp", "2026-12-17T05:00:00.000Z");
    const open = [{ number: 9, url: "u", title: "t", body: `${fingerprintMarker("slug")}\n${sweepMarker("S1")}`, state: "open", stateReason: null }];
    const { github, calls } = githubStub(open);
    const res = await fileFindings(
      {
        github,
        config: CONFIG,
        window: { start: "a", end: "b" },
        observed: (f) => observedSignalCounts(data, "S1", f),
        leaseHeld: HELD,
        evidenceLinks: () => [],
        recordIssueSignals: (n, f) => recordIssueSignals(data, CONFIG.repo, n, f),
        sweepKey: "S1",
      },
      parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }]).findings,
    );
    assertEquals(res.created, ["u"]);
    assertEquals(calls, []);
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp"]), [9]);
  });
});

test("replaying a failed filing never comments on or reopens a fixed issue, and records coverage", async () => {
  await withData(async (data) => {
    await data
      .open()
      .exec(
        "INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, findings, created_at, updated_at) VALUES ('S1', 'a', 'b', 'failed', 1, 1, '', ?, '2026-12-17T05:00:00Z', '2026-12-17T05:00:00Z')",
        [JSON.stringify([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }])],
      );
    await insertSignal(data, "old", "fp", "2026-12-17T05:00:00.000Z");
    await recordIssueSignals(data, CONFIG.repo, 9, ["other"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    const closed = [{ number: 9, url: "u", title: "t", body: fingerprintMarker("slug"), state: "closed", stateReason: "completed" }];
    const { github, calls } = githubStub(closed);
    const res = await replayFailedFilings(data, { github, config: CONFIG, leaseHeld: HELD }, new Date("2026-12-17T07:00:00Z"), "S2");
    assertEquals(res, { replayed: ["S1"], failed: [] });
    assertEquals(calls, []);
    assertEquals(issuesCoveringSignals(data, CONFIG.repo, ["fp"]), [9]);
  });
});

test("overlap matching ignores signal fingerprints not observed in this sweep (no wrong-issue recurrence)", async () => {
  await withData(async (data) => {
    // Issue 50 covers old-fp; this sweep only observed new-fp.
    await recordIssueSignals(data, CONFIG.repo, 50, ["old-fp"]);
    await insertSignal(data, "s1", "new-fp", "2026-12-17T05:00:00.000Z");
    const open = [{ number: 50, url: "https://github.com/acme/friction/issues/50", title: "T", body: fingerprintMarker("slug-a"), state: "open" }];
    const { github, calls } = githubStub(open);
    await fileFindings(
      {
        github,
        config: CONFIG,
        window: { start: "a", end: "b" },
        observed: (f) => observedSignalCounts(data, "S1", f),
        leaseHeld: HELD,
        evidenceLinks: () => [],
        issuesForSignals: (fps) => issuesCoveringSignals(data, CONFIG.repo, fps),
        recordIssueSignals: (n, fps) => recordIssueSignals(data, CONFIG.repo, n, fps),
      },
      parseFindings([{ fingerprint: "slug-b", title: "B", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["old-fp", "new-fp"] }]).findings,
    );
    // Matched nothing on the unobserved old-fp: the observed new-fp files as a NEW issue.
    assertEquals(calls, ["create"]);
  });
});

test("an outage declared while listComments is awaiting GitHub suppresses the stale regression comment (#1382 review)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "new", "fp", "2026-12-17T08:15:00.000Z");
    const { github, calls } = githubStub();
    const list = github.listComments;
    github.listComments = async (r, n) => {
      await addOutage(data, { start: "2026-12-17T08:00:00Z", end: "2026-12-17T09:00:00Z", reason: "engine outage" });
      return list(r, n);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") });
    assertEquals(calls, []);
    assertEquals(res.regressed, []);
  });
});

test("concurrent fix checks on one data layer post a single regression comment (#1382 review)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "new", "fp", "2026-12-17T08:15:00.000Z");
    const { github, calls } = githubStub();
    const deps = { data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") };
    await Promise.all([checkFixes(deps), checkFixes(deps)]);
    assertEquals(calls.filter((c) => c.startsWith("comment:")).length, 1);
  });
});

test("an outage excluding one of two hits during listComments defers the stale regression comment (#1382 review)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "a", "fp", "2026-12-17T08:15:00.000Z");
    await insertSignal(data, "b", "fp", "2026-12-17T10:15:00.000Z");
    const { github, calls } = githubStub();
    const list = github.listComments;
    github.listComments = async (r, n) => {
      await addOutage(data, { start: "2026-12-17T08:00:00Z", end: "2026-12-17T09:00:00Z", reason: "engine outage" });
      return list(r, n);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") });
    // The verdict is still `regressed`, but the body cited the excluded hit: nothing stale is posted.
    assertEquals(calls, []);
    assertEquals(res.regressed, []);
  });
});

test("an outage declared during the recurrence listComments posts no comment and reopens nothing (#1382 review)", async () => {
  await withData(async (data) => {
    await insertSignal(data, "a", "fp", "2026-12-17T03:10:00.000Z");
    const closed = [{ number: 9, url: "u", title: "t", body: fingerprintMarker("slug"), state: "closed", stateReason: "completed" }];
    const { github, calls } = githubStub(closed);
    const list = github.listComments;
    github.listComments = async (r, n) => {
      await addOutage(data, { start: "2026-12-17T03:00:00Z", end: "2026-12-17T04:00:00Z", reason: "outage" });
      return list(r, n);
    };
    const { findings } = parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp"] }]);
    const res = await fileFindings(
      { github, config: CONFIG, window: { start: "a", end: "b" }, observed: (f) => observedSignalCounts(data, "S1", f), leaseHeld: HELD, evidenceLinks: () => [], sweepKey: "S1" },
      findings,
    );
    assertEquals(calls, []);
    assertEquals(res.updated, []);
  });
});

test("issue #1526: a failed filing's post-deploy recurrence is a regression after the release-step replay, never a verified close", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp-old"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T06:05:00.000Z", 5);
    // Sweep F1 collected a post-deploy recurrence, but its filing failed: no issue coverage yet.
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, created_at, updated_at) VALUES ('F1', ?, ?, 'collected', 1, 1, ?, ?)", [
        "2026-12-17T06:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
      ]);
    await insertSignal(data, "recur", "fp-new", "2026-12-17T06:30:00.000Z", "F1");
    const kept = parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp-new"] }]).findings;
    await markFailed(data, "F1", "boom", new Date("2026-12-17T07:01:00Z"), kept);
    const closed: FrictionIssue[] = [{ number: 9, url: "https://github.com/acme/friction/issues/9", title: "t", body: fingerprintMarker("slug"), state: "closed", stateReason: "completed" }];
    const { github, calls, states } = githubStub(closed);
    states.set(9, { state: "closed", stateReason: "completed" });
    // Verification is withheld while the failed filing is unresolved.
    const withheld = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(withheld.verified, []);
    assertEquals(withheld.pending, [9]);
    assertEquals(calls, []);
    // The release step replays F1 (recording coverage) and only THEN runs the fix check.
    const now = new Date("2026-12-17T09:00:00Z");
    const engine = { searchProcessInstances: async () => [{ processInstanceKey: "S2", state: "ACTIVE" }] } as unknown as EngineClient;
    assert((await acquireLease(data, engine, "S2", now, 3_600_000)).acquired);
    const fixes: unknown[] = [];
    assert(await replayAndRelease(data, "S2", { github, config: CONFIG }, () => now, () => {}, (r) => fixes.push(r)));
    assertEquals(fixes, [{ regressed: [9], verified: [], pending: [] }]);
    assert(calls.includes("reopen:9"), calls.join(","));
    assert(!calls.includes("close:9"), calls.join(","));
  });
});

test("issue #1526 review: an analyst-timeout sweep left `collected` withholds verification of a fix", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp-old"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T06:05:00.000Z", 5);
    // Sweep T1 collected a post-deploy signal, but the analyst SLA elapsed: no findings, no filing.
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, created_at, updated_at) VALUES ('T1', ?, ?, 'collected', 1, 1, ?, ?)", [
        "2026-12-17T06:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
      ]);
    await insertSignal(data, "recur", "fp-new", "2026-12-17T06:30:00.000Z", "T1");
    const { github, calls } = githubStub();
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.verified, []);
    assertEquals(res.pending, [9]);
    assertEquals(calls, []);
  });
});

test("issue #1526 review: a release after a FAILED collection (no current sweep row) never verifies a fix", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp-old"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T06:05:00.000Z", 5);
    const now = new Date("2026-12-17T09:00:00Z");
    const engine = { searchProcessInstances: async () => [{ processInstanceKey: "C1", state: "ACTIVE" }] } as unknown as EngineClient;
    // Holder C1's collection failed: it committed no sweep row, so the run log may be stale.
    assert((await acquireLease(data, engine, "C1", now, 3_600_000)).acquired);
    const { github, calls } = githubStub();
    const fixes: unknown[] = [];
    assert(await replayAndRelease(data, "C1", { github, config: CONFIG }, () => now, () => {}, (r) => fixes.push(r)));
    assertEquals(fixes, []);
    assert(!calls.includes("close:9"), calls.join(","));
  });
});

test("issue #1526 review: a release after a successful collection verifies a clean fix", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp-old"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "after", "2026-12-17T06:05:00.000Z", 5);
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, created_at, updated_at) VALUES ('C2', ?, ?, 'noop', 5, 0, ?, ?)", [
        "2026-12-17T06:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
        "2026-12-17T07:00:00.000Z",
      ]);
    const now = new Date("2026-12-17T09:00:00Z");
    const engine = { searchProcessInstances: async () => [{ processInstanceKey: "C2", state: "ACTIVE" }] } as unknown as EngineClient;
    assert((await acquireLease(data, engine, "C2", now, 3_600_000)).acquired);
    const { github, states } = githubStub();
    states.set(9, { state: "open", stateReason: null });
    const fixes: { verified?: number[] }[] = [];
    assert(await replayAndRelease(data, "C2", { github, config: CONFIG }, () => now, () => {}, (r) => fixes.push(r as { verified?: number[] })));
    assertEquals(fixes[0]?.verified, [9]);
  });
});

test("issue #1623: a sweep left `collected` by an analyst timeout is resumed by the next sweep's analysis", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    // Sweep T1 collected a post-deploy signal; its analyst SLA elapsed, so it stays `collected`.
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES ('T1', ?, ?, 'collected', 1, 1, 'd', ?, ?)", [
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
      ]);
    await insertSignal(data, "stranded", "fp-stranded", "2026-01-01T06:00:00.000Z", "T1");
    // A pending fix for a DIFFERENT fingerprint, with enough clean post-deploy runs to verify: it must
    // stay pending (never closed) while T1's analysis is unfinished (`unanalysed` fails closed).
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp-other"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2025-12-31T00:00:00Z" });
    await insertRuns(data, "after", "2025-12-31T00:05:00.000Z", 5);
    // T1's release step (reached via the analyst-SLA boundary) marks it `unanalysed`.
    const t1Now = new Date("2026-01-01T12:30:00.000Z");
    assertEquals((await acquireLease(data, empty, "T1", t1Now, CONFIG.leaseMs)).acquired, true);
    const { github, calls } = githubStub();
    const fixes: unknown[] = [];
    assert(await replayAndRelease(data, "T1", { github, config: CONFIG }, () => t1Now, () => {}, (r) => fixes.push(r)));
    assertEquals(fixes, [], "no fix is verified (or regressed) while T1 is unanalysed");
    assert(!calls.includes("close:9"), calls.join(","));
    const again = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-01-01T13:00:00Z") });
    assertEquals(again.verified, []);
    assertEquals(again.pending, [9]);
    assert(!calls.includes("close:9"), calls.join(","));
    assertEquals(data.source().db.all<{ status: string }>("SELECT status FROM friction_sweeps WHERE sweep_key = 'T1'")[0]?.status, "unanalysed");
    // The next sweep finds nothing new, yet must re-run analysis over T1's stranded signals.
    const res = await collectFriction({ data, engine: empty, sweepKey: "S2", now: new Date("2026-01-02T00:00:00.000Z"), config: CONFIG, baseUrl: "http://h" });
    assertEquals(res.status, "collected");
    assertEquals(res.signalCount, 1);
    assert(res.digest.includes("fp-stranded"), res.digest);
    const sweeps = new Map(data.source().db.all<{ sweep_key: string; status: string }>("SELECT sweep_key, status FROM friction_sweeps").map((r) => [r.sweep_key, r.status]));
    assertEquals(sweeps.get("T1"), "resumed");
    assertEquals(sweeps.get("S2"), "collected");
    assertEquals(observedSignalCounts(data, "S2", ["fp-stranded"]).occurrences, 1, "the filer recounts the adopted signals under the resuming sweep");
  });
});

test("issue #1623 review: inactive `collected` sweeps (released pre-upgrade or lease expired) are adopted; a live analyst's is not", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const insertSweep = (key: string, start: string, end: string) =>
      data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'collected', 1, 1, 'd', ?, ?)", [key, start, end, end, end]);
    // OLD: released before the `unanalysed` marker existed (no lease at all).
    await insertSweep("OLD", "2025-12-01T00:00:00.000Z", "2026-01-01T06:00:00.000Z");
    await insertSignal(data, "old", "fp-old", "2026-01-01T03:00:00.000Z", "OLD");
    // EXP: its lease expired before its release step ran.
    await insertSweep("EXP", "2026-01-01T06:00:00.000Z", "2026-01-01T12:00:00.000Z");
    await insertSignal(data, "exp", "fp-exp", "2026-01-01T09:00:00.000Z", "EXP");
    assertEquals((await acquireLease(data, empty, "EXP", new Date("2026-01-01T12:00:00.000Z"), CONFIG.leaseMs)).acquired, true);
    const s2Now = new Date("2026-01-01T12:00:00.000Z").getTime() + CONFIG.leaseMs + 60_000;
    const res = await collectFriction({ data, engine: empty, sweepKey: "S2", now: new Date(s2Now), config: CONFIG, baseUrl: "http://h" });
    assertEquals(res.status, "collected");
    assertEquals(res.signalCount, 2);
    // Issue #1831: the analysis start reaches back to the oldest ADOPTED SIGNAL (not an inherited row start);
    // both adopted signals are newer than the fresh start here, so it is the fresh start.
    assertEquals(res.windowStart, "2025-12-31T13:01:00.000Z", "the returned window spans the adopted signals");
    const rows = new Map(data.source().db.all<{ sweep_key: string; status: string; window_start: string }>("SELECT sweep_key, status, window_start FROM friction_sweeps").map((r) => [r.sweep_key, r]));
    assertEquals(rows.get("OLD")?.status, "resumed");
    assertEquals(rows.get("EXP")?.status, "resumed");
    assertEquals(rows.get("S2")?.window_start, "2025-12-31T13:01:00.000Z", "the persisted window spans the adopted signals");

    // S2 times out too (left `collected`, lease expired): S3 adopts it and keeps the ORIGINAL start.
    // Meanwhile LIVE holds an unexpired lease while still `collected`: it must not be adopted.
    const liveAt = new Date(s2Now + CONFIG.leaseMs + 60_000);
    await insertSweep("LIVE", "2026-01-02T00:00:00.000Z", "2026-01-02T01:00:00.000Z");
    await insertSignal(data, "live", "fp-live", "2026-01-02T00:30:00.000Z", "LIVE");
    assertEquals((await acquireLease(data, empty, "LIVE", liveAt, CONFIG.leaseMs)).acquired, true);
    const res3 = await collectFriction({ data, engine: empty, sweepKey: "S3", now: liveAt, config: CONFIG, baseUrl: "http://h" });
    assertEquals(res3.windowStart, "2026-01-01T03:00:00.000Z", "a second timeout still reaches back to the oldest adopted signal");
    assertEquals(res3.signalCount, 2);
    assert(!res3.digest.includes("fp-live"), res3.digest);
    const after = new Map(data.source().db.all<{ sweep_key: string; status: string }>("SELECT sweep_key, status FROM friction_sweeps").map((r) => [r.sweep_key, r.status]));
    assertEquals(after.get("S2"), "resumed");
    assertEquals(after.get("LIVE"), "collected");
  });
});

test("issue #1623 review: stranded sweeps are adopted only while the digest stays untruncated; the rest stay stranded", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const insertUnanalysed = (key: string, start: string, end: string) =>
      data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'unanalysed', 1, 1, 'd', ?, ?)", [key, start, end, end, end]);
    await insertUnanalysed("A", "2026-01-01T00:00:00.000Z", "2026-01-01T06:00:00.000Z");
    await insertSignal(data, "a", "fp-a", "2026-01-01T03:00:00.000Z", "A");
    await insertUnanalysed("B", "2026-01-01T06:00:00.000Z", "2026-01-01T12:00:00.000Z");
    await insertSignal(data, "b", "fp-b", "2026-01-01T09:00:00.000Z", "B");
    // A budget that fits A's group alone (one excerpt) but not A + B: adopting B would omit a group.
    const now = new Date("2026-01-01T12:00:00.000Z");
    const aOnly = buildDigest(
      { start: "2026-01-01T00:00:00.000Z", end: now.toISOString() },
      [{ id: "a", kind: "tool_error", runKey: "pi:a", runUrl: "https://example.com/run/a", fingerprint: "fp-a", excerpt: "x", occurredAt: "2026-01-01T03:00:00.000Z" }],
      [],
      1_000_000,
    );
    const res = await collectFriction({ data, engine: empty, sweepKey: "S", now, config: { ...CONFIG, digestMaxChars: aOnly.length + 80 }, baseUrl: "http://h" });
    assert(res.digest.includes("fp-a") && !res.digest.includes("[digest truncated]"), res.digest);
    assert(!res.digest.includes("fp-b"), res.digest);
    const rows = new Map(data.source().db.all<{ sweep_key: string; status: string }>("SELECT sweep_key, status FROM friction_sweeps").map((r) => [r.sweep_key, r.status]));
    assertEquals(rows.get("A"), "resumed");
    assertEquals(rows.get("B"), "unanalysed", "the overflowing sweep stays stranded for a later sweep");
    assertEquals(data.source().db.all<{ sweep_key: string }>("SELECT sweep_key FROM friction_signals WHERE id = ?", ["b"])[0]?.sweep_key, "B");
  });
});

test("issue #1623 review: fresh signals filling the budget never starve the oldest stranded sweep; an overflowing later one is skipped, not a barrier", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const insertUnanalysed = (key: string, start: string, end: string) =>
      data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'unanalysed', 1, 1, 'd', ?, ?)", [key, start, end, end, end]);
    await insertUnanalysed("A", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    await insertSignal(data, "a", "fp-a", "2026-01-01T00:30:00.000Z", "A");
    await insertUnanalysed("B", "2026-01-01T01:00:00.000Z", "2026-01-01T02:00:00.000Z");
    for (let i = 0; i < 40; i++) await insertSignal(data, `b${i}`, `fp-b${i}`, "2026-01-01T01:30:00.000Z", "B");
    await insertUnanalysed("C", "2026-01-01T02:00:00.000Z", "2026-01-01T03:00:00.000Z");
    await insertSignal(data, "c", "fp-c", "2026-01-01T02:30:00.000Z", "C");
    // Consecutive collects, each with FRESH signals that alone overflow a small budget.
    let now = new Date("2026-01-01T12:00:00.000Z");
    const statusOf = () => new Map(data.source().db.all<{ sweep_key: string; status: string }>("SELECT sweep_key, status FROM friction_sweeps").map((r) => [r.sweep_key, r.status]));
    // Letters, not digits: `normaliseMessage` folds digits to `<n>`, so numeric-only suffixes would
    // collapse into ONE group and never exhaust the budget.
    const word = (n: number): string => n.toString(26).replace(/[0-9a-p]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 26)));
    const seen = new Set<string>();
    for (let pass = 0; pass < 12 && statusOf().get("C") !== "resumed"; pass++) {
      for (let i = 0; i < 30; i++)
        await captureFrictionFromJob(data, { processInstanceKey: `P${pass}-${i}`, jobKey: `J${pass}-${i}`, variables: { friction: [{ what: `fresh ${word(pass * 100 + i)} ${"y".repeat(200)}`, surface: "AGENTS.md" }] } }, new Date(now.getTime() - 60_000));
      const res = await collectFriction({ data, engine: empty, sweepKey: `S${pass}`, now, config: { ...CONFIG, digestMaxChars: 2000 }, baseUrl: "http://h" });
      // Fresh groups that would not fit are carried to an `unanalysed` sweep, so S's own digest shows all it stores.
      assert(data.source().db.all("SELECT 1 FROM friction_signals WHERE sweep_key = ?", [`S${pass}#carry`]).length > 0, "fresh groups alone overflow the budget");
      // Every stranded signal this sweep adopted is SHOWN to the analyst.
      for (const r of data.source().db.all<{ fingerprint: string }>("SELECT fingerprint FROM friction_signals WHERE sweep_key = ? AND fingerprint LIKE 'fp-%'", [`S${pass}`])) {
        assert(res.digest.includes(`\`${r.fingerprint}\` · `), `adopted ${r.fingerprint} must be in the digest`);
        seen.add(r.fingerprint);
      }
      now = new Date(now.getTime() + 3_600_000);
    }
    assertEquals(seen.size, 42, "every stranded signal is eventually shown");
    const rows = statusOf();
    assertEquals(rows.get("A"), "resumed", "the oldest stranded sweep is adopted despite a full budget");
    assertEquals(rows.get("B"), "resumed", "then the next-oldest becomes the oldest and is adopted");
    assertEquals(rows.get("C"), "resumed");
  });
});

test("issue #1623 review: an overflowing stranded sweep does not block a later one that fits", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const insertUnanalysed = (key: string, start: string, end: string) =>
      data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'unanalysed', 1, 1, 'd', ?, ?)", [key, start, end, end, end]);
    await insertUnanalysed("A", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z");
    await insertSignal(data, "a", "fp-a", "2026-01-01T00:30:00.000Z", "A");
    await insertUnanalysed("B", "2026-01-01T01:00:00.000Z", "2026-01-01T02:00:00.000Z");
    for (let i = 0; i < 40; i++) await insertSignal(data, `b${i}`, `fp-b${i}`, "2026-01-01T01:30:00.000Z", "B");
    await insertUnanalysed("C", "2026-01-01T02:00:00.000Z", "2026-01-01T03:00:00.000Z");
    await insertSignal(data, "c", "fp-c", "2026-01-01T02:30:00.000Z", "C");
    const now = new Date("2026-01-01T12:00:00.000Z");
    const res = await collectFriction({ data, engine: empty, sweepKey: "S", now, config: { ...CONFIG, digestMaxChars: 1500 }, baseUrl: "http://h" });
    assert(res.digest.includes("fp-a") && res.digest.includes("fp-c") && !res.digest.includes("[digest truncated]"), res.digest);
    const rows = new Map(data.source().db.all<{ sweep_key: string; status: string }>("SELECT sweep_key, status FROM friction_sweeps").map((r) => [r.sweep_key, r.status]));
    assertEquals(rows.get("A"), "resumed");
    assertEquals(rows.get("B"), "unanalysed");
    assertEquals(rows.get("C"), "resumed");
  });
});

test("issue #1623 review: a stranded sweep failed by an in-flight filing during collect is not adopted (signals stay for replay)", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES ('T1', ?, ?, 'unanalysed', 1, 1, 'd', ?, ?)", [
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
        "2026-01-01T12:00:00.000Z",
      ]);
    await insertSignal(data, "stranded", "fp-stranded", "2026-01-01T06:00:00.000Z", "T1");
    const { github } = githubStub();
    const kept = parseFindings([{ fingerprint: "slug", title: "T", occurrences: 1, runs: 1, fixSurface: "prompt", targetRepo: "o/r", signalFingerprints: ["fp-stranded"] }]).findings;
    // The expired holder's filing fails T1 while the collect awaits the open-findings listing.
    github.listOpenIssues = async () => {
      await markFailed(data, "T1", "boom", new Date("2026-01-01T23:00:00Z"), kept);
      return [];
    };
    const res = await collectFriction({ data, engine: empty, sweepKey: "S2", now: new Date("2026-01-02T00:00:00.000Z"), config: CONFIG, baseUrl: "http://h", github });
    assertEquals(res.status, "superseded");
    const t1 = data.source().db.all<{ status: string }>("SELECT status FROM friction_sweeps WHERE sweep_key = 'T1'")[0];
    assertEquals(t1?.status, "failed");
    assertEquals(data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = 'T1'")[0]?.n, 1, "T1 keeps its signals for the replay recount");
    assertEquals(data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_sweeps WHERE sweep_key = 'S2'")[0]?.n, 0);
  });
});

test("issue #1623 review: a late filing outcome from an expired holder never overwrites an adopted (`resumed`) sweep", async () => {
  await withData(async (data) => {
    const at = "2026-01-01T06:00:00.000Z";
    for (const key of ["LATE_FAIL", "LATE_FILED"]) {
      await data
        .open()
        .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES (?, ?, ?, 'resumed', 1, 1, 'd', ?, ?)", [key, at, at, at, at]);
    }
    await markFailed(data, "LATE_FAIL", "boom", new Date("2026-01-01T07:00:00.000Z"), [
      { fingerprint: "fp", title: "t", body: "b", occurrences: 3, kind: "error" } as never,
    ]);
    await recordFiled(data, "LATE_FILED", { created: ["https://github.com/o/r/issues/1"], updated: [], skipped: 0 }, "2026-01-01T07:00:00.000Z");
    const rows = new Map(data.source().db.all<{ sweep_key: string; status: string; findings: string | null }>("SELECT sweep_key, status, findings FROM friction_sweeps").map((r) => [r.sweep_key, r]));
    assertEquals(rows.get("LATE_FAIL")?.status, "resumed");
    assertEquals(rows.get("LATE_FAIL")?.findings, null, "a stale failure keeps no replayable findings on the adopted sweep");
    assertEquals(rows.get("LATE_FILED")?.status, "resumed");
  });
});

test("issue #1623 review: a late filed/failed outcome never finalizes a partially adopted sweep (its unseen signals stay recoverable)", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    const end = "2026-01-01T01:00:00.000Z";
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES ('P', '2026-01-01T00:00:00.000Z', ?, 'unanalysed', 1, 1, 'd', ?, ?)", [end, end, end]);
    for (let i = 0; i < 40; i++) await insertSignal(data, `p${i}`, `fp-p${i}`, "2026-01-01T00:30:00.000Z", "P");
    const now = new Date("2026-01-01T12:00:00.000Z");
    await collectFriction({ data, engine: empty, sweepKey: "S", now, config: { ...CONFIG, digestMaxChars: 1500 }, baseUrl: "http://h" });
    const left = () => data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = 'P'")[0]?.n ?? 0;
    const remaining = left();
    assert(remaining > 0 && remaining < 40, `expected a partial drain, ${remaining} left`);
    // The expired holder's in-flight create succeeds (or fails) late.
    await recordFiled(data, "P", { created: ["https://github.com/o/r/issues/1"], updated: [], skipped: 0 }, "2026-01-01T12:01:00.000Z");
    await markFailed(data, "P", "boom", new Date("2026-01-01T12:02:00.000Z"), [{ fingerprint: "fp", title: "t", body: "b", occurrences: 3, kind: "error" } as never]);
    const row = data.source().db.all<{ status: string; findings: string | null }>("SELECT status, findings FROM friction_sweeps WHERE sweep_key = 'P'")[0];
    assertEquals(row?.status, "unanalysed", "a partially adopted sweep stays stranded for recovery");
    assertEquals(row?.findings, null);
    // The next collect still adopts the unseen remainder.
    await collectFriction({ data, engine: empty, sweepKey: "S2", now: new Date("2026-01-01T13:00:00.000Z"), config: { ...CONFIG, digestMaxChars: 1500 }, baseUrl: "http://h" });
    assert(left() < remaining, "the remainder is adopted by a later collect");
  });
});

test("issue #1623 review: fresh groups pushed out by adopted stranded work stay eligible after this sweep is filed", async () => {
  await withData(async (data) => {
    const empty = {
      searchAgentInstancesPage: async () => ({ items: [], page: {} }),
      searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
      searchJobsPage: async () => ({ items: [], page: {} }),
      searchIncidentsPage: async () => ({ items: [], page: {} }),
    } as never;
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, digest, created_at, updated_at) VALUES ('A', ?, ?, 'unanalysed', 1, 1, 'd', ?, ?)", [
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T01:00:00.000Z",
        "2026-01-01T01:00:00.000Z",
        "2026-01-01T01:00:00.000Z",
      ]);
    await insertSignal(data, "a", `fp-a-${"q".repeat(600)}`, "2026-01-01T00:30:00.000Z", "A");
    const now = new Date("2026-01-01T12:00:00.000Z");
    const word = (n: number): string => n.toString(26).replace(/[0-9a-p]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 26)));
    for (let i = 0; i < 20; i++)
      await captureFrictionFromJob(data, { processInstanceKey: `P${i}`, jobKey: `J${i}`, variables: { friction: [{ what: `fresh ${word(i)} ${"y".repeat(200)}`, surface: "AGENTS.md" }] } }, new Date(now.getTime() - 60_000));
    const res = await collectFriction({ data, engine: empty, sweepKey: "S", now, config: { ...CONFIG, digestMaxChars: 2000 }, baseUrl: "http://h" });
    assert(!res.digest.includes("[digest truncated]"), "omitted fresh groups are carried, not cut from S's digest");
    const db = data.source().db;
    // Every signal stored on S was shown; the rest are carried on an `unanalysed` sweep.
    for (const r of db.all<{ fingerprint: string }>("SELECT fingerprint FROM friction_signals WHERE sweep_key = 'S'"))
      assert(res.digest.includes(`\`${r.fingerprint}\` · `), `${r.fingerprint} stored on S must be in its digest`);
    const carried = db.all<{ id: string }>("SELECT id FROM friction_signals WHERE sweep_key = 'S#carry'");
    assert(carried.length > 0, "omitted fresh signals are carried");
    assertEquals(db.all<{ status: string }>("SELECT status FROM friction_sweeps WHERE sweep_key = 'S#carry'")[0]?.status, "unanalysed");
    // S files successfully; an empty collect then adopts the carried signals.
    await db.exec("UPDATE friction_sweeps SET status = 'filed' WHERE sweep_key = 'S'");
    const next = await collectFriction({ data, engine: empty, sweepKey: "S2", now: new Date(now.getTime() + 3_600_000), config: { ...CONFIG, digestMaxChars: 100_000 }, baseUrl: "http://h" });
    assertEquals(next.status, "collected");
    assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = 'S2'")[0]?.n, carried.length, "every carried signal is re-analysed");
    assertEquals(db.all<{ status: string }>("SELECT status FROM friction_sweeps WHERE sweep_key = 'S#carry'")[0]?.status, "resumed");
  });
});

test("an identical re-mark during an in-flight check bumps the fix revision and fences the stale verdict (#1604)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls } = githubStub();
    const comment = github.comment;
    github.comment = async (...a) => {
      const r = await comment(...a);
      // Same version, same deploy: only the revision tells the check its snapshot is stale.
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
      return r;
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.verified, []);
    assertEquals(calls, ["comment:9"]);
    const row = data.source().db.all<{ status: string; revision: number }>("SELECT status, revision FROM friction_fixes WHERE issue_number = 9")[0];
    assertEquals({ status: row?.status, revision: row?.revision }, { status: "pending", revision: 2 });
    // The next pass judges the new revision: the comment is not duplicated, and the fix closes.
    const next = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:05:00Z") });
    assertEquals(next.verified, [9]);
    assertEquals(calls, ["comment:9", "close:9"]);
  });
});

test("an identical re-mark during a regression's issue GET fences the reopen (#1604)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "s1", "fp", "2026-12-17T07:00:00.000Z");
    const { github, calls, states } = githubStub();
    states.set(9, { state: "closed", stateReason: "completed" });
    const getIssue = github.getIssue;
    github.getIssue = async (...a) => {
      const r = await getIssue(...a);
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
      return r;
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.regressed, []);
    assertEquals(calls, ["comment:9"]);
  });
});

// Issue #1692: the revision CAS cannot fence a re-mark that lands while the GitHub close/reopen
// request itself is in flight (check-then-act against an external API). The bound is that the stale
// verdict makes no further write, and the next pass reconciles the issue state against the new revision.
test("a re-mark during the in-flight close leaves the new revision pending; the next pass reopens on its regression (#1692)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertRuns(data, "r", "2026-12-17T07:00:00.000Z", 3);
    const { github, calls, states } = githubStub();
    const close = github.close;
    github.close = async (...a) => {
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v2", deployedAt: "2026-12-17T08:30:00Z" });
      return close(...a);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.verified, [], "the stale verdict records nothing");
    assertEquals(calls, ["comment:9", "close:9"]);
    const row = data.source().db.all<{ status: string; revision: number; version: string }>("SELECT status, revision, version FROM friction_fixes WHERE issue_number = 9")[0];
    assertEquals({ status: row?.status, revision: row?.revision, version: row?.version }, { status: "pending", revision: 2, version: "v2" });
    // The new revision regresses: the next pass reopens the issue the stale close left closed.
    await insertSignal(data, "s2", "fp", "2026-12-17T09:00:00.000Z");
    const next = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T09:05:00Z") });
    assertEquals(next.regressed, [9]);
    assertEquals(calls, ["comment:9", "close:9", "comment:9", "reopen:9"]);
    assertEquals(states.get(9)?.state, "open");
  });
});

test("a re-mark during the in-flight reopen leaves the new revision pending; the next pass closes once it verifies (#1692)", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1", deployedAt: "2026-12-17T06:00:00Z" });
    await insertSignal(data, "s1", "fp", "2026-12-17T07:00:00.000Z");
    const { github, calls, states } = githubStub();
    states.set(9, { state: "closed", stateReason: "completed" });
    const reopen = github.reopen;
    github.reopen = async (...a) => {
      await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v2", deployedAt: "2026-12-17T07:30:00Z" });
      return reopen(...a);
    };
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T08:00:00Z") });
    assertEquals(res.regressed, [], "the stale verdict records nothing");
    assertEquals(calls, ["comment:9", "reopen:9"]);
    assertEquals(data.source().db.all<{ status: string }>("SELECT status FROM friction_fixes WHERE issue_number = 9")[0]?.status, "pending");
    // The new revision verifies cleanly: the next pass closes the issue the stale reopen left open.
    await insertRuns(data, "r", "2026-12-17T08:00:00.000Z", 3);
    const next = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 3, leaseHeld: HELD, now: new Date("2026-12-17T09:00:00Z") });
    assertEquals(next.verified, [9]);
    assertEquals(calls, ["comment:9", "reopen:9", "comment:9", "close:9"]);
    assertEquals(states.get(9)?.state, "closed");
  });
});

// Issue #1831 review: an aged-out carried signal keeps its evidence for the fix check.
async function insertExpired(data: DataLayer, id: string, fp: string, occurredAt: string): Promise<void> {
  await data
    .open()
    .exec(
      "INSERT INTO friction_expired_signals (id, kind, sweep_key, expired_at, fingerprint, run_key, run_url, occurred_at) VALUES (?, 'tool_error', 'S9', '2026-12-17T11:00:00.000Z', ?, ?, ?, ?)",
      [id, fp, `pi:${id}`, `https://example.com/run/${id}`, occurredAt],
    );
}

test("review: an expired covered signal after the deploy still reopens the issue", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertExpired(data, "gone", "fp", "2026-12-17T08:15:00.000Z");
    const { github, calls, states } = githubStub();
    states.set(9, { state: "closed", stateReason: "completed" });
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 0, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") });
    assertEquals(res.regressed, [9]);
    assertEquals(calls, ["comment:9", "reopen:9"]);
  });
});

test("review: an expired unclassified signal after the deploy withholds verification", async () => {
  await withData(async (data) => {
    await recordIssueSignals(data, CONFIG.repo, 9, ["fp"]);
    await markFixed(data, { repo: CONFIG.repo, issue: 9, version: "v1.2.0", deployedAt: "2026-12-17T06:00:00Z" });
    await insertExpired(data, "other", "other-fp", "2026-12-17T08:15:00.000Z");
    const { github, calls } = githubStub();
    const res = await checkFixes({ data, github, repo: CONFIG.repo, verifyRuns: 0, leaseHeld: HELD, now: new Date("2026-12-17T12:00:00Z") });
    assertEquals(res.pending, [9]);
    assertEquals(calls, []);
  });
});
