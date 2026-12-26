// Issue #1139: auto-accept and overlap detection — authorization and ordering hardening.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  type AutoAcceptGithub,
  admitWithAutoAcceptPolicy,
  applyAutoAccept,
  readAutoAcceptDecision,
  readAutoAcceptPolicy,
  setAutoAcceptPolicy,
} from "./autoAccept.ts";
import { serialTx } from "./serialTx.ts";
import { closerLookAssessorEnabled, dispatchFollowUpPolicyFrom, loadMergeProtocolChecked, loadMergeProtocolOutcome } from "./mergeProtocol.ts";
import { nextOverlapRev, type OverlapIo, overlapBodyRev, readOverlapProjectionRev, recordOverlaps, stampOverlapProjection, refreshOverlapBodies, renderOverlapSection, resolveReversedOverlapEdges } from "./prOverlap.ts";
import { fireDepsTimeout, resolveReversedOverlapDependencies } from "./overlapOrdering.ts";
import { autoAcceptWithPolicy, closerLookAssessorEnabledFor, ownsRunLive, unreadableFlags } from "../workers/converge-gate/worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const HEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const BENIGN = "### 🔵 Needs a closer look\n\nHuman assessment is needed to evaluate naming consistency in the poller.";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-1139-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedPr(data: DataLayer, n: number, extra: Record<string, unknown> = {}): Promise<void> {
  await data.table("pull_requests", "pr_key").insert({
    pr_key: `o/r#${n}`,
    repo: "o/r",
    number: n,
    url: `https://github.com/o/r/pull/${n}`,
    status: "waiting_deps",
    created_at: `2026-11-30T0${n}:00:00Z`,
    updated_at: "t",
    ...extra,
  });
}

const pendingRow = (data: DataLayer, key: string) =>
  data.source().db.all<{ pending: number | null; after_rounds: number }>("SELECT pending, after_rounds FROM auto_accept_policies WHERE subject_key = ?", [key])[0];

// ---- One policy resolver for every entry point ----

test("#1139 policy resolver: an explicit value is committed; an omitted one CLEARS a stale threshold for a NEW run", async () => {
  await withData(async (data) => {
    await admitWithAutoAcceptPolicy(data, "o/r#5", 2, async () => "started", () => true);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 2);
    assertEquals(pendingRow(data, "o/r#5")?.pending, null, "finalized, not pending");
    // The run settles; a new run is started WITHOUT the field — it must not inherit `2`.
    await admitWithAutoAcceptPolicy(data, "o/r#5", undefined, async () => "started", () => true);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), null);
  });
});

test("#1139 policy resolver: an ADOPTED live run without the field keeps its own threshold", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "o/r#5", 3);
    const { before } = await admitWithAutoAcceptPolicy(data, "o/r#5", undefined, async () => "adopted", () => false);
    assertEquals(before, 3);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 3);
  });
});

test("#1139 policy resolver: a CRASH mid-init (between journal and finalize) reads as OFF, never as a stale or requested threshold", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "o/r#5", 1);
    let crash!: () => void;
    const hung = new Promise<string>((_r, reject) => (crash = () => reject(new Error("unreachable"))));
    // The admission never returns: this is the window a process crash leaves behind.
    const inFlight = admitWithAutoAcceptPolicy(data, "o/r#5", 4, () => hung, () => true).catch(() => null);
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(pendingRow(data, "o/r#5")?.pending, 1, "intent is journalled before admission");
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 0, "a pending row is explicitly OFF (overrides a repo default)");
    // On restart, the next admission recovers the journalled PRIOR (not the half-applied value).
    crash();
    await inFlight;
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 1, "a failed admission restores the committed prior");
  });
});

test("#1139 policy resolver: a row left PENDING by a dead process is recovered explicitly OFF, never as the prior run's threshold", async () => {
  await withData(async (data) => {
    // Simulate the on-disk state a crash leaves: pending with a journalled prior of 2.
    data
      .source()
      .db.run(
        "INSERT INTO auto_accept_policies (subject_key, after_rounds, updated_at, pending, prior_after_rounds, prior_present) VALUES ('o/r#5', 0, 't', 1, 2, 1)",
      );
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 0);
    const { before } = await admitWithAutoAcceptPolicy(data, "o/r#5", undefined, async () => "adopted", () => false);
    // The crashed admission may have created the run now being adopted (possibly requesting 0): the
    // journalled prior belongs to an older run, so restoring it would re-authorize stale policy.
    assertEquals(before, 0, "an ambiguous pending recovery is explicitly OFF");
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 0, "the prior run's threshold is not reinstated");
    // A request that names a value still commits it normally.
    await admitWithAutoAcceptPolicy(data, "o/r#5", 3, async () => "adopted", () => false);
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 3);
  });
});

test("#1139 policy resolver: a throwing admission restores the prior (no partial policy)", async () => {
  await withData(async (data) => {
    await assertRejects(() => admitWithAutoAcceptPolicy(data, "o/r#5", 4, async () => Promise.reject(new Error("boom")), () => true));
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), null);
  });
});

test("#1139 policy resolver: the journal/finalize writes never join (and roll back with) another handler's open transaction", async () => {
  await withData(async (data) => {
    setAutoAcceptPolicy(data, "o/r#5", 2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Another handler holds a serialTx open (suspended on an await) and later rolls it back.
    const other = serialTx(data.source(), async () => {
      await gate;
      throw new Error("rollback");
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 5));
    let admitted!: () => void;
    const admission = new Promise<string>((r) => (admitted = () => r("started")));
    const run = admitWithAutoAcceptPolicy(data, "o/r#5", 0, () => admission, () => true);
    await new Promise((r) => setTimeout(r, 5));
    release();
    await other;
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(pendingRow(data, "o/r#5")?.pending, 1, "the journal committed on its own, after the rollback");
    admitted();
    await run;
    assertEquals(readAutoAcceptPolicy(data, ["o/r#5"]), 0, "the requested 0 sticks; the old threshold is not restored");
  });
});

test("#1139 every run entry point admits through the ONE policy resolver", () => {
  // start (HTTP + MCP), converge-only/convergence loop (HTTP + MCP), Adopt, and the follow-up starter.
  const doors: [string, RegExp][] = [
    ["operations/startFeature.ts", /admitWithAutoAcceptPolicy(Held)?\(/],
    ["operations/startConvergenceLoop.ts", /admitWithAutoAcceptPolicy(Held)?\(/],
    ["app/mcpStart.ts", /admitWithAutoAcceptPolicy(Held)?\([\s\S]*startFeature\(/],
    ["app/mcpStart.ts", /admitWithAutoAcceptPolicy(Held)?\([\s\S]*submitPr\(/],
    ["app/unmanagedPrPass.ts", /admitWithAutoAcceptPolicyHeld\(/],
    ["app/autoAccept.ts", /admitWithAutoAcceptPolicy(Held)?\([\s\S]*startFeature\(data, engine, parsed, base, converge/],
  ];
  for (const [file, re] of doors) assert(re.test(readFileSync(join(APP_ROOT, file), "utf8")), `${file} must admit via the policy resolver`);
  for (const file of ["operations/startFeature.ts", "operations/startConvergenceLoop.ts", "app/mcpStart.ts", "app/unmanagedPrPass.ts", "app/prSubmit.ts"]) {
    const src = readFileSync(join(APP_ROOT, file), "utf8");
    assert(!/\bsetAutoAcceptPolicy\(|\bclearAutoAcceptPolicy\(/.test(src), `${file} must not write the policy outside the resolver`);
  }
});

// ---- Descriptor read failure → fail closed ----

test("#1139 loadMergeProtocolOutcome: absent vs unreadable vs ok are distinguished; transient rethrows", async () => {
  assertEquals(await loadMergeProtocolOutcome("o/r", "", async () => null), { kind: "absent" });
  assertEquals(
    await loadMergeProtocolOutcome("o/r", "", async () => {
      throw new Error("HTTP 403: forbidden");
    }),
    { kind: "unreadable" },
  );
  assertEquals(await loadMergeProtocolOutcome("o/r", "", async (_r, p) => (p.endsWith(".json") ? "{not json" : null)), { kind: "unreadable" });
  await assertRejects(() =>
    loadMergeProtocolOutcome("o/r", "", async () => {
      throw new Error("HTTP 503: unavailable");
    }),
  );
});

test("#1139 autoAcceptWithPolicy: an UNREADABLE descriptor fails closed (escalates) even with NO per-run opt-in", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const stub = { data } as unknown as Parameters<typeof autoAcceptWithPolicy>[0]; // biome-ignore lint/plugin: minimal stub
    const args = { prKey: "o/r#7", repo: "o/r", prNumber: 7, head: HEAD, round: 9, reviewBody: BENIGN };
    const out = await autoAcceptWithPolicy(stub, args, { token: "", meta: null, issueKeys: [], runPolicy: null, protocol: null, protocolUnreadable: true }, async () => null);
    assertEquals(out?.decision, "escalate");
    assertEquals(readAutoAcceptDecision(data, "o/r#7", HEAD)?.decision, "escalate");
    // A confirmed-ABSENT descriptor is simply "not configured".
    const none = await autoAcceptWithPolicy(stub, { ...args, head: "f".repeat(40) }, { token: "", meta: null, issueKeys: [], runPolicy: null, protocol: null }, async () => null);
    assertEquals(none, null);
    // Strict-invalid but READABLE + run opted in: still escalates (fail closed) yet never flags the
    // assessor bypass, so the closer-look assessor keeps running (PR #1457 review).
    const loose = await autoAcceptWithPolicy(stub, { ...args, head: "e".repeat(40) }, { token: "", meta: null, issueKeys: [], runPolicy: 3, protocol: null, protocolUnreadable: true, looseReadable: true }, async () => null);
    assertEquals(loose?.decision, "escalate");
    assertEquals(loose?.protocolUnreadable, false);
    assertEquals(out?.protocolUnreadable, true);
  });
});

// ---- Superseded job / moved head never authorises ----

function fakeGithub() {
  const calls = { issues: 0, comments: 0 };
  const gh: AutoAcceptGithub = {
    async createIssue(repo) {
      calls.issues++;
      return { number: 900 + calls.issues, url: `https://github.com/${repo}/issues/${900 + calls.issues}` };
    },
    async comment() {
      calls.comments++;
    },
    async updateIssueBody() {},
    async findIssueByMarker() {
      return null;
    },
    async hasCommentWithMarker() {
      return false;
    },
  };
  return { gh, calls };
}

const ctx = {
  prKey: "o/r#7",
  repo: "o/r",
  prNumber: 7,
  head: HEAD,
  round: 3,
  findings: BENIGN,
  afterRounds: 3,
  failingChecks: 0,
  issueTexts: [] as string[],
  baseBranch: "main",
};

test("#1139 applyAutoAccept: a SUPERSEDED job (owner or head moved) files nothing and posts no acceptance", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    const out = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => false });
    assertEquals([out.decision, out.category], ["escalate", "superseded"]);
    assertEquals(calls, { issues: 0, comments: 0 });
  });
});

test("#1139 applyAutoAccept: a job superseded WHILE filing the follow-up never posts the acceptance (CAS before the post)", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    let checks = 0;
    const out = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => ++checks < 2 });
    assertEquals(out.category, "superseded");
    assertEquals(calls.comments, 0, "the authorising comment is never posted");
    // A current job completes the acceptance on redelivery.
    const ok = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => true });
    assertEquals(ok.decision, "accept");
    assertEquals(calls.comments, 1);
  });
});

test("#1139 applyAutoAccept: a job superseded DURING the follow-up marker lookup files no issue", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    let current = true;
    gh.findIssueByMarker = async () => {
      current = false; // ownership moves while the (paginated) lookup is in flight
      return null;
    };
    const out = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => current });
    assertEquals(out.category, "superseded");
    assertEquals(calls, { issues: 0, comments: 0 }, "no follow-up is filed for the superseded job");
  });
});

test("#1139 applyAutoAccept: a job superseded during the COMMENT-marker lookup that finds the comment records no acceptance (PR #1457 review)", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    let current = true;
    gh.hasCommentWithMarker = async () => {
      current = false; // ownership moves while the lookup is in flight; an earlier comment exists
      return true;
    };
    const out = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => current });
    assertEquals([out.decision, out.category], ["escalate", "superseded"]);
    assertEquals(calls.comments, 0);
    const rows = await data.table("merges", "id").find({ pr_key: "o/r#7" });
    assertEquals(rows.filter((r) => String(r.outcome) === "assessment-accepted").length, 0, "no acceptance recorded");
  });
});

test("#1139 applyAutoAccept: a COMPLETED acceptance replay is still fenced — a superseded delivery never re-authorises it (PR #1457 review)", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    const ok = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => true });
    assertEquals(ok.decision, "accept");
    assertEquals(calls.comments, 1);
    // A delayed delivery that has since lost ownership replays the completed row: superseded, no effects.
    const stale = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => false });
    assertEquals([stale.decision, stale.category], ["escalate", "superseded"]);
    assertEquals(calls, { issues: 1, comments: 1 });
    // The stored acceptance is preserved for a still-current delivery.
    const again = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => true });
    assertEquals(again.decision, "accept");
  });
});

test("#1139 applyAutoAccept: a COMPLETED replay superseded while its queued ledger write waits is not carried forward (PR #2022 review)", async () => {
  await withData(async (data) => {
    await seedPr(data, 7, { status: "waiting_merge" });
    const { gh, calls } = fakeGithub();
    const ok = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => true });
    assertEquals(ok.decision, "accept");
    // The entry fence passes; ownership moves while the queued decision write waits.
    let checks = 0;
    const stale = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => ++checks < 2 });
    assertEquals([stale.decision, stale.category], ["escalate", "superseded"]);
    assertEquals(calls, { issues: 1, comments: 1 });
  });
});

for (const commentExists of [true, false]) {
  test(`#1139 applyAutoAccept: a job superseded while its queued comment stamp waits records no acceptance (comment ${commentExists ? "already on the PR" : "just posted"}, PR #2022 review)`, async () => {
    await withData(async (data) => {
      await seedPr(data, 7, { status: "waiting_merge" });
      const { gh } = fakeGithub();
      gh.hasCommentWithMarker = async () => commentExists;
      // Ownership moves during the stamp: every fence before it passes, any fence after it fails.
      const stamped = () => Number(readAutoAcceptDecision(data, ctx.prKey, ctx.head)?.comment_posted) === 1;
      const accepted = async () =>
        (await data.table("merges", "id").find({ pr_key: ctx.prKey })).filter((r) => String(r.outcome) === "assessment-accepted").length;
      const out = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => !stamped() });
      assertEquals(stamped(), true, "the run reached the stamp");
      assertEquals([out.decision, out.category], ["escalate", "superseded"]);
      assertEquals(await accepted(), 0, "no acceptance recorded");
      // The current owner's delivery completes it from the stamped row.
      const ok = await applyAutoAccept(data, gh, { ...ctx, stillCurrent: async () => true });
      assertEquals(ok.decision, "accept");
      assertEquals(await accepted(), 1);
    });
  });
}

test("#1139 ownsRunLive: authorisation requires a POSITIVE, live owner match (fails closed on missing identity)", async () => {
  await withData(async (data) => {
    const app = { data };
    assertEquals(await ownsRunLive(app, "o/r#7", "77"), false, "no row");
    await seedPr(data, 7, { status: "waiting_merge" });
    assertEquals(await ownsRunLive(app, "o/r#7", "77"), false, "row without an owner");
    await data.table("pull_requests", "pr_key").update("o/r#7", { process_key: "77" });
    assertEquals(await ownsRunLive(app, "o/r#7", null), false, "job without an instance key");
    assertEquals(await ownsRunLive(app, "o/r#7", "88"), false, "a different owner");
    assertEquals(await ownsRunLive(app, "o/r#7", "77"), true, "the live owner");
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "merged" });
    assertEquals(await ownsRunLive(app, "o/r#7", "77"), false, "a terminal run");
    // An ORPHANED run keeps its old owner key (reconcile does not clear it) yet is not live.
    await data.table("pull_requests", "pr_key").update("o/r#7", { status: "orphaned" });
    assertEquals(await ownsRunLive(app, "o/r#7", "77"), false, "an orphaned run with its old owner key retained");
  });
});

// ---- Overlap: deterministic reversal resolution ----

test("#1139 resolveReversedOverlapEdges: a mutual wait resolves the same way whatever order the edges are read in", () => {
  const cands = new Map([
    ["o/r#1", { prKey: "o/r#1", status: "waiting_merge", createdAt: "2026-11-30T02:00:00Z" }],
    ["o/r#2", { prKey: "o/r#2", status: "waiting_review", createdAt: "2026-11-30T01:00:00Z" }],
  ]);
  const edges = [
    { pr_key: "o/r#1", depends_on_key: "o/r#2", source: "overlap" },
    { pr_key: "o/r#2", depends_on_key: "o/r#1", source: "overlap" },
  ];
  const a = resolveReversedOverlapEdges(edges, (k) => cands.get(k) ?? null);
  const b = resolveReversedOverlapEdges([...edges].reverse(), (k) => cands.get(k) ?? null);
  // #1 is further along (waiting_merge) so it leads: drop #1 -> #2, keep #2 -> #1.
  assertEquals(a, [{ pr_key: "o/r#1", depends_on_key: "o/r#2" }]);
  assertEquals(b, a);
  // A hard edge outranks an automatic one regardless of leadership.
  const mixed = [
    { pr_key: "o/r#1", depends_on_key: "o/r#2", source: null },
    { pr_key: "o/r#2", depends_on_key: "o/r#1", source: "overlap" },
  ];
  assertEquals(resolveReversedOverlapEdges(mixed, (k) => cands.get(k) ?? null), [{ pr_key: "o/r#2", depends_on_key: "o/r#1" }]);
  // Two hard edges are the declarer's cycle — untouched.
  assertEquals(resolveReversedOverlapEdges(mixed.map((e) => ({ ...e, source: null })), () => null), []);
});

test("#1139 resolveReversedOverlapDependencies: drops exactly one edge of an A<->B reversal, idempotently", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, { status: "waiting_review" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#1','o/r#2','t','overlap'), ('o/r#2','o/r#1','t','overlap')`);
    assertEquals(await resolveReversedOverlapDependencies(data), [{ pr_key: "o/r#1", depends_on_key: "o/r#2" }]);
    assertEquals(await resolveReversedOverlapDependencies(data), []);
    const left = db.all<{ pr_key: string; depends_on_key: string }>("SELECT pr_key, depends_on_key FROM pr_dependencies");
    assertEquals(left.map((e) => ({ ...e })), [{ pr_key: "o/r#2", depends_on_key: "o/r#1" }]);
  });
});

// ---- Overlap: body refresh CAS + revision marker ----

function memOverlapData() {
  const rows: Record<string, unknown>[] = [];
  const rev: { rev: number; fp: string | null } = { rev: 1, fp: null };
  const data = {
    open: () => ({
      exec: async (sql: string, p: unknown[]) => {
        if (sql.startsWith("UPDATE overlap_projection_rev")) {
          if (p[1] !== rev.rev || p[2] !== rev.fp) return { changed: 0 };
          rev.rev++;
          rev.fp = String(p[0]);
          return { changed: 1 };
        }
        rows.push({ pr_key: p[0], other_key: p[1], relation: p[2], files: p[3], created_at: p[4] });
        return { changed: 1 };
      },
      query: async () => [{ ...rev }],
    }),
    table: (name: string) => ({
      async all() {
        return name === "pr_dependencies" ? [] : rows;
      },
      async find(where: Record<string, unknown>) {
        const src = name === "pr_dependencies" ? [] : rows;
        return src.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      },
    }),
  } as unknown as DataLayer; // biome-ignore lint/plugin: in-memory seam
  return data;
}

test("#1139 renderOverlapSection: the revision marker round-trips and survives an emptied section", () => {
  const body = renderOverlapSection("hello", [{ prKey: "o/r#2", other: "o/r#1", relation: "leads", files: ["x"] }], 42);
  assertEquals(overlapBodyRev(body), 42);
  const emptied = renderOverlapSection(body, [], 43);
  assertEquals(overlapBodyRev(emptied), 43);
  assert(!emptied.includes("Overlapping PRs"));
  assertEquals(renderOverlapSection(emptied, [], 44).match(/nwf-overlap:rev/g)?.length, 1, "one marker, never accumulated");
  assert(nextOverlapRev(1) < nextOverlapRev(1), "revisions are strictly increasing");
});

test("#1139 refreshOverlapBodies: a body edited between read and write fails the CAS and is re-rendered, never clobbered", async () => {
  const data = memOverlapData();
  await recordOverlaps(data.open(), [{ prKey: "o/r#2", other: "o/r#1", relation: "informational", files: ["x"] }]);
  let body = "hello";
  let reads = 0;
  const io: Pick<OverlapIo, "fetchBody" | "updateBody"> = {
    fetchBody: async () => {
      reads++;
      // A human edits the description right after the refresher's first read.
      if (reads === 2) body = "hello, edited";
      return body;
    },
    updateBody: async (_r, _n, next) => {
      body = next;
    },
  };
  await refreshOverlapBodies(data, ["o/r#2"], "", io, 50, { attempts: 3, baseDelayMs: 1 });
  assert(body.startsWith("hello, edited"), `the concurrent edit is preserved: ${JSON.stringify(body)}`);
  assert(body.includes("Overlapping PRs"));
});

test("#1139 refreshOverlapBodies: a body already stamped with a NEWER revision is never overwritten by an older writer", async () => {
  const data = memOverlapData();
  await recordOverlaps(data.open(), [{ prKey: "o/r#2", other: "o/r#1", relation: "informational", files: ["x"] }]);
  const newer = renderOverlapSection("hello", [], Number.MAX_SAFE_INTEGER);
  let writes = 0;
  const io: Pick<OverlapIo, "fetchBody" | "updateBody"> = {
    fetchBody: async () => newer,
    updateBody: async () => {
      writes++;
    },
  };
  await refreshOverlapBodies(data, ["o/r#2"], "", io);
  assertEquals(writes, 0);
});

// ---- Overlap: deps-timeout persisted + guarded ----

test("#1139 fireDepsTimeout: an ORPHANED run (old owner key retained) releases nothing", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, { status: "orphaned", process_key: "77" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    const out = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {} });
    assertEquals(out, { verdict: "rewait", ignored: true });
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 1, "the edge is untouched");
  });
});

test("#1139 fireDepsTimeout: a timer firing after the run RESOLVED releases nothing and is recorded", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, { status: "merged", process_key: "77" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    const out = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {} });
    assertEquals(out, { verdict: "rewait", ignored: true });
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 1, "the edge is untouched");
    assertEquals(db.all<{ verdict: string }>("SELECT verdict FROM pr_deps_timeouts WHERE job_key = 'j1'")[0]?.verdict, "ignored");
  });
});

test("#1139 fireDepsTimeout: a SUPERSEDED instance's timer cannot strip the replacement run's edges", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, { process_key: "99" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    const out = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {} });
    assertEquals(out.ignored, true);
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 1);
  });
});

test("#1139 fireDepsTimeout: the live owner's timer releases, and a REDELIVERY replays the recorded verdict", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, { process_key: "77" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    const first = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {}, isMerged: async () => false });
    assertEquals(first.ignored, false);
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 0, "the overlap edge is released");
    // A new overlap edge appears; a redelivered job for the SAME firing must not act again.
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    const replay = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {} });
    assertEquals(replay.verdict, first.verdict);
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 1, "the replay released nothing");
  });
});

test("#1139 fireDepsTimeout: ownership moving DURING the hard-edge reads is seen by the in-transaction guard", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 3, { status: "waiting_merge" });
    await seedPr(data, 2, { process_key: "77" });
    const db = data.source().db;
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
    db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#3','t','declared')`);
    const out = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", {
      refreshBodies: async () => {},
      isMerged: async () => {
        // A replacement run takes over the PR while the timer awaits GitHub.
        db.run("UPDATE pull_requests SET process_key = '99' WHERE pr_key = 'o/r#2'");
        return false;
      },
    });
    assertEquals(out.ignored, true);
    assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 2, "the replacement run's edges survive");
  });
});

test("#1139 fireDepsTimeout: a recorded ESCALATE is not replayed once ownership moved (or the run resolved) before redelivery", async () => {
  for (const change of ["UPDATE pull_requests SET process_key = '99' WHERE pr_key = 'o/r#2'", "UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#2'"]) {
    await withData(async (data) => {
      await seedPr(data, 3, { status: "waiting_merge" });
      await seedPr(data, 2, { process_key: "77" });
      const db = data.source().db;
      db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#3','t','declared')`);
      const first = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {}, isMerged: async () => false });
      assertEquals(first, { verdict: "escalate", ignored: false });
      db.run(change);
      const replay = await fireDepsTimeout(data, "o/r#2", "j1", "77", "", { refreshBodies: async () => {}, isMerged: async () => false });
      assertEquals(replay, { verdict: "rewait", ignored: true }, change);
    });
  }
});

test("#1139 fireDepsTimeout: an EMPTY timer owner or a KEYLESS row never establishes ownership (fail closed)", async () => {
  for (const [timerOwner, rowKey] of [["", "77"], ["77", null]] as const) {
    await withData(async (data) => {
      await seedPr(data, 1, { status: "waiting_merge" });
      await seedPr(data, 2, rowKey === null ? {} : { process_key: rowKey });
      const db = data.source().db;
      db.run(`INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')`);
      const out = await fireDepsTimeout(data, "o/r#2", "j1", timerOwner, "", { refreshBodies: async () => {}, isMerged: async () => false });
      assertEquals(out, { verdict: "rewait", ignored: true });
      assertEquals(db.all("SELECT pr_key FROM pr_dependencies").length, 1, "nothing released");
    });
  }
});

test("#1139 overlap_projection_rev: every projection mutation bumps the durable revision in the same transaction", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, { status: "waiting_merge" });
    await seedPr(data, 2, {});
    const db = data.source().db;
    const rev = async () => readOverlapProjectionRev(data);
    let last = await rev();
    for (const sql of [
      "INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')",
      "INSERT INTO pr_overlaps (pr_key, other_key, relation, files, created_at) VALUES ('o/r#2','o/r#1','informational','[]','t')",
      "DELETE FROM pr_overlaps",
      "DELETE FROM pr_dependencies",
      "UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#1'",
    ]) {
      db.run(sql);
      const now = await rev();
      assert(now > last, sql);
      last = now;
    }
  });
});

test("#1139 refreshOverlapBodies: a writer whose projection is older than the body's revision never overwrites it, whatever its resume time", async () => {
  await withData(async (data) => {
    await seedPr(data, 2, {});
    const stale = await readOverlapProjectionRev(data);
    const newer = renderOverlapSection("hello", [], stale + 5);
    let writes = 0;
    await refreshOverlapBodies(data, ["o/r#2"], "", {
      fetchBody: async () => newer,
      updateBody: async () => {
        writes++;
      },
    });
    assertEquals(writes, 0);
  });
});

test("#1139 refreshOverlapBodies: an A→B→A projection re-stamps the current revision, so a delayed B writer cannot restore obsolete content", async () => {
  await withData(async (data) => {
    await seedPr(data, 2, {});
    const latest = await readOverlapProjectionRev(data);
    // The body shows content A (empty section) stamped with an OLD revision; the latest projection is A again.
    let body = renderOverlapSection("hello", [], latest - 2);
    await refreshOverlapBodies(data, ["o/r#2"], "", {
      fetchBody: async () => body,
      updateBody: async (_r, _n, next) => {
        body = next;
      },
    });
    const stamped = await readOverlapProjectionRev(data);
    assert(stamped >= latest);
    assertEquals(overlapBodyRev(body), stamped, "the current revision is persisted even when content is unchanged");
    // A delayed writer holding obsolete content B at latest-1 now sees a newer stamp and backs off.
    assert((overlapBodyRev(body) ?? 0) > latest - 1);
  });
});

test("#1139 stampOverlapProjection: two different snapshots never share a revision, even for inputs no trigger sees", async () => {
  await withData(async (data) => {
    await seedPr(data, 2, {});
    const a = new Map([["o/r#2", []]]);
    const b = new Map([["o/r#2", [{ other: "o/r#1", relation: "informational" as const, files: ["x"], otherState: { status: "queued", round: 3 } }]]]);
    const ra = await stampOverlapProjection(data, a, async () => a);
    // Only the rendered round changed (current_round has no trigger): the revision must still advance.
    const rb = await stampOverlapProjection(data, b, async () => b);
    assert(ra !== null && rb !== null);
    assert((rb ?? 0) > (ra ?? 0), "a different rendered snapshot gets a strictly newer revision");
    assertEquals(await stampOverlapProjection(data, b, async () => b), rb, "the same snapshot reuses its revision");
  });
});

test("#1139 stampOverlapProjection: a snapshot that straddled a mutation (re-read differs) is deferred, never stamped", async () => {
  await withData(async (data) => {
    await seedPr(data, 2, {});
    const a = new Map([["o/r#2", []]]);
    const b = new Map([["o/r#2", [{ other: "o/r#1", relation: "leads" as const, files: [] }]]]);
    assertEquals(await stampOverlapProjection(data, a, async () => b), null);
  });
});

test("#1139 closerLookAssessorEnabledFor: a malformed descriptor disables the assessor even after a good policy was cached", async () => {
  const good = async (_r: string, p: string) => (p.endsWith(".json") ? JSON.stringify({ requiredChecks: ["ci"], closerLookAssessor: true }) : null);
  const bad = async (_r: string, p: string) => (p.endsWith(".json") ? "{not json" : null);
  assertEquals(await closerLookAssessorEnabledFor("o/r", "", good), true);
  assertEquals(closerLookAssessorEnabled((await loadMergeProtocolChecked("o/r", "", good)) ?? { closerLookAssessor: false }), true, "cache warmed");
  // Warm cache, then the descriptor turns malformed: the strict uncached read must disable the assessor.
  assertEquals(await closerLookAssessorEnabledFor("o/r", "", bad), false);
  assertEquals(await closerLookAssessorEnabledFor("o/r", "", async () => null), true, "absent → default protocol");
});

test("#1139 refreshOverlapBodies: a projection written by a transaction that ROLLS BACK is never captured or stamped", async () => {
  await withData(async (data) => {
    await seedPr(data, 1, {});
    await seedPr(data, 2, {});
    const committed = await readOverlapProjectionRev(data);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    // Another handler's transaction writes an overlap edge, then suspends and finally rolls back.
    const doomed = serialTx(data.open(), async (t) => {
      await t.exec("INSERT INTO pr_overlaps (pr_key, other_key, relation, files, created_at) VALUES ('o/r#2','o/r#1','waits-on','[\"x\"]','t')", []);
      await t.exec("INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES ('o/r#2','o/r#1','t','overlap')", []);
      entered();
      await gate;
      throw new Error("rollback");
    });
    await inside;
    let body = "hello";
    const refresh = refreshOverlapBodies(data, ["o/r#2"], "", {
      fetchBody: async () => body,
      updateBody: async (_r, _n, next) => {
        body = next;
      },
    });
    // Give the refresh every chance to read the uncommitted projection before the rollback lands.
    await new Promise((r) => setTimeout(r, 20));
    release();
    await assertRejects(() => doomed);
    await refresh;
    assert(!body.includes("o/r#1"), "the rolled-back edge never reaches the body");
    const rendered = overlapBodyRev(body);
    const now = await readOverlapProjectionRev(data);
    assert(rendered === null || rendered <= now, "the body never carries a revision above the committed one");
    assert(now >= committed);
  });
});

test("#1139 closerLookAssessorEnabledFor: strict-invalid but readable descriptors keep the assessor setting; only unparseable disables", async () => {
  const at = (body: string) => async (_r: string, p: string) => (p.endsWith(".json") ? body : null);
  assertEquals(await closerLookAssessorEnabledFor("o/r1", "", at(JSON.stringify({ closerLookAssessor: true }))), true, "no requiredChecks");
  assertEquals(await closerLookAssessorEnabledFor("o/r2", "", at(JSON.stringify({ land: { method: "squash" } }))), true, "land settings only");
  assertEquals(await closerLookAssessorEnabledFor("o/r3", "", at(JSON.stringify({ closerLookAssessor: false }))), false, "explicitly off");
  assertEquals(await closerLookAssessorEnabledFor("o/r4", "", at("{not json")), false, "unparseable");
  // Auto-accept still fails closed on the strict-invalid descriptor.
  assertEquals((await loadMergeProtocolOutcome("o/r1", "", at(JSON.stringify({ closerLookAssessor: true })))).kind, "unreadable");
});

test("#1139 unreadableFlags: only a descriptor with no loose policy bypasses the assessor", async () => {
  const at = (body: string) => async (_r: string, p: string) => (p.endsWith(".json") ? body : null);
  const noChecks = await loadMergeProtocolOutcome("o/f1", "", at(JSON.stringify({ closerLookAssessor: true })));
  assertEquals(unreadableFlags(noChecks), { protocolUnreadable: false, looseReadable: true });
  const optIn = await loadMergeProtocolOutcome("o/f2", "", at(JSON.stringify({ autoAcceptAfterRounds: 3 })));
  assertEquals(unreadableFlags(optIn), { protocolUnreadable: true, looseReadable: true });
  const bad = await loadMergeProtocolOutcome("o/f3", "", at("{not json"));
  assertEquals(unreadableFlags(bad), { protocolUnreadable: true, looseReadable: false });
  assertEquals(unreadableFlags({ kind: "absent" }), { protocolUnreadable: false, looseReadable: false });
});

test("#1308 dispatch-time follow-up policy: loose descriptor without requiredChecks is honoured; unreadable throws", async () => {
  const at = (raw: string) => async (_r: string, p: string) => (p.endsWith(".json") ? raw : null);
  assertEquals(dispatchFollowUpPolicyFrom(await loadMergeProtocolOutcome("o/a", "", at(JSON.stringify({ followUps: "dispatch" }))), "o/a"), "dispatch");
  assertEquals(dispatchFollowUpPolicyFrom(await loadMergeProtocolOutcome("o/b", "", async () => null), "o/b"), null);
  let threw = false;
  try {
    dispatchFollowUpPolicyFrom(await loadMergeProtocolOutcome("o/c", "", at("{not json")), "o/c");
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});
