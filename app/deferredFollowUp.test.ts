// Issue #1359: deferred-from-review follow-ups — the canonical body/label, the backlink parser, the
// per-repo release-gate mode, and the gate's "merged since the last release" filter.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { drainGithubCalls } from "./githubUsage.ts";
import { followUpIssue } from "./autoAccept.ts";
import {
  DEFERRED_LABEL,
  type DeferredIssue,
  defaultDeferredGithub,
  deferredFollowUpBody,
  fileDeferredFollowUp,
  ensureLabelVia,
  isTagContainsStatus,
  knownLimitationsSection,
  parseDeferredSource,
  deferredIssueKey,
  recordDeferredFollowUp,
  deferredRevision,
  syncDeferredFollowUps,
  releaseGateItems,
  releaseGateListing,
  releaseGateMode,
} from "./deferredFollowUp.ts";
import { classifyGithubError, GithubReadError } from "./githubTransient.ts";

const HEAD = "68de21cabcdef0123456789abcdef0123456789a";

function migrate(db: DatabaseSync) {
  for (const f of ["265_deferred_followups.sql", "267_deferred_followups_filed_at_provenance.sql"]) {
    db.exec(readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8"));
  }
}

function all(db: DatabaseSync) {
  return { all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])) as T[] };
}

test("#1359 body starts with the backlink, then the finding summary and why it was deferred", () => {
  const body = deferredFollowUpBody({ prUrl: "https://github.com/o/r/pull/7", head: HEAD, summary: "naming nit", reason: "round cap", extra: "<!-- m -->" });
  assert.ok(body.startsWith("Deferred from https://github.com/o/r/pull/7 at 68de21c\n"));
  assert.ok(body.indexOf("naming nit") < body.indexOf("round cap"));
  assert.ok(body.includes("<!-- m -->"));
  assert.deepEqual(parseDeferredSource(body), { prUrl: "https://github.com/o/r/pull/7", repo: "o/r", number: 7, sha7: "68de21c" });
  assert.equal(parseDeferredSource("no backlink here"), null);
});

test("#1359 the round-cap follow-up uses the one canonical body (backlink first, marker kept)", () => {
  const issue = followUpIssue({ prKey: "o/r#7", prUrl: "https://github.com/o/r/pull/7", head: HEAD, round: 3, findings: "a\nb" });
  assert.ok(issue.body.startsWith("Deferred from https://github.com/o/r/pull/7 at 68de21c"));
  assert.ok(issue.body.includes("nwf:auto-accept-followup o/r#7@"));
  assert.ok(issue.body.includes("> a\n> b"));
});

test("#1359 fileDeferredFollowUp ensures the label on demand, then files the labelled issue", async () => {
  const calls: string[] = [];
  const made = await fileDeferredFollowUp(
    {
      async ensureLabel(repo, label) {
        calls.push(`label ${repo} ${label.name}`);
      },
      async createIssue(repo, issue) {
        calls.push(`issue ${repo} ${issue.labels.join(",")} ${issue.body.split("\n")[0]}`);
        return { number: 9, url: "" };
      },
    },
    "o/r",
    { title: "t", prUrl: "https://github.com/o/r/pull/7", head: HEAD, summary: "s", reason: "why" },
  );
  assert.deepEqual(calls, [`label o/r ${DEFERRED_LABEL}`, `issue o/r ${DEFERRED_LABEL} Deferred from https://github.com/o/r/pull/7 at 68de21c`]);
  assert.equal(made.url, "https://github.com/o/r/issues/9");
});

test("#1359 ensureLabelVia: checks first, creates when absent, tolerates a concurrent create, rethrows a real failure", async () => {
  const run = async (existsSeq: boolean[], createFails: boolean) => {
    const log: string[] = [];
    let i = 0;
    const p = ensureLabelVia({
      exists: async () => {
        log.push("exists");
        return existsSeq[i++] ?? false;
      },
      create: async () => {
        log.push("create");
        // The gh transport's duplicate-label error carries no "already_exists" text.
        if (createFails) throw new Error("gh: Validation Failed (HTTP 422)");
      },
    });
    return { p, log };
  };
  const present = await run([true], false);
  await present.p;
  assert.deepEqual(present.log, ["exists"]);
  const absent = await run([false], false);
  await absent.p;
  assert.deepEqual(absent.log, ["exists", "create"]);
  const raced = await run([false, true], true);
  await raced.p;
  assert.deepEqual(raced.log, ["exists", "create", "exists"]);
  const broken = await run([false, false], true);
  await assert.rejects(broken.p, /Validation Failed/);
});

test("#1359 tag containment: only behind/identical mean already released (fail closed otherwise)", () => {
  assert.ok(isTagContainsStatus("behind"));
  assert.ok(isTagContainsStatus("identical"));
  assert.ok(!isTagContainsStatus("ahead"));
  assert.ok(!isTagContainsStatus("diverged"));
  assert.ok(!isTagContainsStatus(""));
});

test("#1359 release-gate mode is per repo and defaults to approval", () => {
  assert.equal(releaseGateMode("o/r", undefined), "approval");
  assert.equal(releaseGateMode("O/R", "x/y=approval, o/r=notes"), "notes");
  assert.equal(releaseGateMode("o/r", "o/r=bogus"), "approval");
});

test("#1359 gate items: only follow-ups whose source PR merged and is not in the last release tag", () => {
  const issue = (n: number, pr: number): DeferredIssue => ({
    number: n,
    url: `https://github.com/o/r/issues/${n}`,
    title: `f${n}`,
    body: deferredFollowUpBody({ prUrl: `https://github.com/o/r/pull/${pr}`, head: HEAD, summary: "s", reason: "r" }),
    createdAt: "2026-12-01T00:00:00Z",
  });
  // PR 1 is not in the last tag, PR 2 is, PR 3 is unmerged. Inclusion is by tag, not by date: PR 1's
  // merge time predates PR 2's, yet only PR 2 is in the tag (a late-published release).
  const merged: Record<number, { mergedAt: string; inLastRelease: boolean } | null> = {
    1: { mergedAt: "2026-11-01T00:00:00Z", inLastRelease: false },
    2: { mergedAt: "2026-12-10T00:00:00Z", inLastRelease: true },
    3: null,
  };
  const issues = [issue(12, 3), issue(11, 2), issue(10, 1), { ...issue(13, 1), body: "hand-filed, no backlink" }];
  const items = releaseGateItems(issues, (s) => merged[s.number] ?? null);
  assert.deepEqual(items.map((i) => i.number), [10]);
  assert.ok(knownLimitationsSection(items).startsWith("## Known limitations\n\n- f10 (https://github.com/o/r/issues/10"));
  assert.equal(knownLimitationsSection([]), "");
  assert.ok(releaseGateListing(items).startsWith("#10 f10"));
});

test("#1359 token transport: a non-OK response keeps its HTTP status + retry headers (a 503 is transient, not permanent)", async () => {
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ message: "Service Unavailable" }), { status: 503, statusText: "Service Unavailable", headers: { "retry-after": "30" } });
  try {
    const gh = defaultDeferredGithub("t");
    for (const call of [
      () => gh.ensureLabel("o/r", { name: DEFERRED_LABEL, color: "ededed", description: "d" }),
      () => gh.addLabels("o/r", 9, [DEFERRED_LABEL]),
      () => gh.listOpenDeferred("o/r"),
    ]) {
      const err = await call().then(
        () => null,
        (e: unknown) => e,
      );
      assert(err instanceof GithubReadError, "structured GithubReadError");
      assert.equal(err.status, 503);
      assert(err.retryAt !== null, "Retry-After preserved");
      assert.equal(classifyGithubError(err).transient, true);
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
});

test("#1359 parseDeferredSource accepts the closer-look assessor's follow-up form", () => {
  const body = "Deferred from the review of https://github.com/o/r/pull/42 (head `68de21c`). The closer-look assessor accepted the head and deferred this concern.\n\nx";
  assert.deepEqual(parseDeferredSource(body), { prUrl: "https://github.com/o/r/pull/42", repo: "o/r", number: 42, sha7: "68de21c" });
});

test("#1359 token transport goes through githubFetch with site deferred-followup.api", async () => {
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  drainGithubCalls();
  try {
    await defaultDeferredGithub("t").listOpenDeferred("o/r");
    assert.ok(drainGithubCalls().some((c) => c.site === "deferred-followup.api"), "call attributed to deferred-followup.api");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
});

test("#1359 upsert corrects filed_at to an older GitHub createdAt, never to a newer one", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-12-10T00:00:00Z" });
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-01-01T00:00:00Z" });
  const read = () => (db.prepare("SELECT filed_at FROM deferred_followups").get() as { filed_at: string }).filed_at;
  assert.equal(read(), "2026-01-01T00:00:00.000Z");
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-12-15T00:00:00Z" });
  assert.equal(read(), "2026-01-01T00:00:00.000Z");
});

test("#1408 filed_at is normalised to one canonical ISO form, so mixed-precision stamps compare by instant", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  const read = () => (db.prepare("SELECT filed_at FROM deferred_followups").get() as { filed_at: string }).filed_at;
  // A local-clock stamp (millisecond precision) then GitHub's createdAt for an EARLIER instant in the
  // same second-prefix: a raw string compare ('Z' > '.') would keep the later local stamp.
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-12-10T00:00:00.500Z" });
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-12-10T00:00:00Z" });
  assert.equal(read(), "2026-12-10T00:00:00.000Z");
  // A non-UTC offset is normalised to UTC too.
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-12-09T20:00:00-05:00" });
  assert.equal(read(), "2026-12-10T00:00:00.000Z");
});

test("#1408 an authoritative GitHub createdAt is the one clock: it replaces a locally-stamped filed_at", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  const read = () => (db.prepare("SELECT filed_at FROM deferred_followups").get() as { filed_at: string }).filed_at;
  recordDeferredFollowUp(sync, { ...row, filedAt: "2025-01-01T00:00:00Z" }); // a skewed local stamp
  syncDeferredFollowUps(sync, "o/r", [{ number: 5, url: "u", title: "t", body: "", createdAt: "2026-03-01T00:00:00Z" }]);
  assert.equal(read(), "2026-03-01T00:00:00.000Z");
  // A non-authoritative re-record never moves it later; an invalid stamp never lands.
  recordDeferredFollowUp(sync, { ...row, filedAt: "not a date" });
  assert.equal(read(), "2026-03-01T00:00:00.000Z");
});

test("#1408 a non-authoritative retry never replaces an authoritative GitHub filed_at, even with an earlier local clock", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  const read = () => db.prepare("SELECT filed_at, filed_at_authoritative AS a FROM deferred_followups").get() as { filed_at: string; a: number | null };
  // Provisional stamps: the earliest wins.
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-03-01T00:00:05Z" });
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-03-01T00:00:02Z" });
  assert.deepEqual({ ...read() }, { filed_at: "2026-03-01T00:00:02.000Z", a: null });
  syncDeferredFollowUps(sync, "o/r", [{ number: 5, url: "u", title: "t", body: "", createdAt: "2026-03-01T00:00:03Z" }]);
  assert.deepEqual({ ...read() }, { filed_at: "2026-03-01T00:00:03.000Z", a: 1 });
  // A retry from a host whose clock is behind GitHub (explicit or fallback stamp) keeps GitHub's time.
  recordDeferredFollowUp(sync, { ...row, filedAt: "2026-02-01T00:00:00Z" });
  recordDeferredFollowUp(sync, row);
  assert.deepEqual({ ...read() }, { filed_at: "2026-03-01T00:00:03.000Z", a: 1 });
});

test("#1408 migration 267 canonicalises legacy filed_at values so they compare and order by instant", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../db/migrations/265_deferred_followups.sql", import.meta.url), "utf8"));
  const ins = db.prepare("INSERT INTO deferred_followups (issue_key, repo, issue_number, issue_url, filed_at, updated_at) VALUES (?, 'o/r', ?, 'u', ?, 'x')");
  ins.run("o/r#5", 5, "2026-12-10T00:00:00Z");
  ins.run("o/r#6", 6, "2026-12-09T19:00:01-05:00");
  ins.run("o/r#7", 7, "2026-12-10T00:00:00.250Z");
  ins.run("o/r#8", 8, "garbage");
  db.exec(readFileSync(new URL("../db/migrations/267_deferred_followups_filed_at_provenance.sql", import.meta.url), "utf8"));
  const rows = db.prepare("SELECT issue_number AS n, filed_at FROM deferred_followups ORDER BY n").all() as { n: number; filed_at: string }[];
  assert.deepEqual(rows.map((r) => r.filed_at), ["2026-12-10T00:00:00.000Z", "2026-12-10T00:00:01.000Z", "2026-12-10T00:00:00.250Z", "garbage"]);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  // The legacy row now compares by instant against an incoming later-in-the-same-second stamp.
  recordDeferredFollowUp(sync, { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null, filedAt: "2026-12-10T00:00:00.500Z" });
  assert.equal((db.prepare("SELECT filed_at FROM deferred_followups WHERE issue_number = 5").get() as { filed_at: string }).filed_at, "2026-12-10T00:00:00.000Z");
});

test("#1359 an authoritative sync clears a removed backlink; a plain filer never erases attribution", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const read = () => db.prepare("SELECT source_pr_url, source_sha7 FROM deferred_followups").get() as { source_pr_url: string | null; source_sha7: string | null };
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: "https://github.com/o/r/pull/7", sourceSha7: "68de21c" };
  recordDeferredFollowUp(sync, row);
  recordDeferredFollowUp(sync, { ...row, sourcePrUrl: null, sourceSha7: null });
  assert.deepEqual({ ...read() }, { source_pr_url: "https://github.com/o/r/pull/7", source_sha7: "68de21c" });
  syncDeferredFollowUps(sync, "o/r", [{ number: 5, url: "u", title: "t", body: "backlink removed", createdAt: "2026-12-10T00:00:00Z" }]);
  assert.deepEqual({ ...read() }, { source_pr_url: null, source_sha7: null });
});

test("#1359 token transport bounds every request with an abort deadline", async () => {
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  const prevFetch = globalThis.fetch;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const signals: unknown[] = [];
  globalThis.fetch = async (_u: unknown, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await defaultDeferredGithub("t").listOpenDeferred("o/r");
    assert.ok(signals.length > 0 && signals.every((s) => s instanceof AbortSignal), "every token request carries a signal");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
});

test("#1359 issue_key is case-canonical: one open row per issue regardless of repo casing", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const row = { number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  recordDeferredFollowUp(sync, { ...row, repo: "O/R" });
  recordDeferredFollowUp(sync, { ...row, repo: "o/r" });
  syncDeferredFollowUps(sync, "O/r", [{ number: 5, url: "u", title: "t", body: "", createdAt: "2026-12-10T00:00:00Z" }]);
  const n = (db.prepare("SELECT COUNT(*) AS n FROM deferred_followups_open").get() as { n: number }).n;
  assert.equal(n, 1);
  assert.equal(deferredIssueKey("Owner/Repo", 9), "owner/repo#9");
});

test("#1359 a non-authoritative re-record never reopens a row GitHub sync closed; an authoritative sync does", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const state = () => (db.prepare("SELECT state FROM deferred_followups").get() as { state: string }).state;
  const row = { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  recordDeferredFollowUp(sync, row);
  assert.equal(state(), "open");
  syncDeferredFollowUps(sync, "o/r", []);
  assert.equal(state(), "closed");
  recordDeferredFollowUp(sync, row); // e.g. an auto-accept retry re-filing the same issue
  assert.equal(state(), "closed");
  syncDeferredFollowUps(sync, "o/r", [{ number: 5, url: "u", title: "t", body: "", createdAt: "2026-12-10T00:00:00Z" }]);
  assert.equal(state(), "open");
});

test("#1359 sync never closes a follow-up recorded AFTER the GitHub list was taken (record-vs-collect race)", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const state = (n: number) => (db.prepare("SELECT state FROM deferred_followups WHERE issue_number = ?").get(n) as { state: string }).state;
  const row = { repo: "o/r", url: "u", title: "t", sourcePrUrl: null, sourceSha7: null };
  recordDeferredFollowUp(sync, { ...row, number: 4 });
  const asOf = deferredRevision(all(db)); // the collect step snapshots GitHub here…
  recordDeferredFollowUp(sync, { ...row, number: 5 }); // …then a filer records #5, absent from that snapshot
  syncDeferredFollowUps(sync, "o/r", [], asOf);
  assert.equal(state(4), "closed", "a row older than the snapshot that GitHub no longer lists is closed");
  assert.equal(state(5), "open", "a row recorded after the snapshot is not closed by it");
});

test("#1359 a stale sync (list read before a newer sync closed the row) never reopens it", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const state = () => (db.prepare("SELECT state FROM deferred_followups").get() as { state: string }).state;
  recordDeferredFollowUp(sync, { repo: "o/r", number: 5, url: "u", title: "t", sourcePrUrl: null, sourceSha7: null });
  const staleAsOf = deferredRevision(all(db)); // the stale sync snapshots here, before the close
  syncDeferredFollowUps(sync, "o/r", [], deferredRevision(all(db)));
  assert.equal(state(), "closed");
  const issue = { number: 5, url: "u", title: "stale", body: "", createdAt: "2026-12-10T00:00:00Z" };
  syncDeferredFollowUps(sync, "o/r", [issue], staleAsOf); // listed before the close
  assert.equal(state(), "closed");
  assert.equal((db.prepare("SELECT title FROM deferred_followups").get() as { title: string }).title, "t");
});

test("#1359 consecutive serialized refreshes in the SAME millisecond still apply the newer snapshot (frozen clock)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T00:00:00.000Z") });
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sync = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])) };
  const get = () => db.prepare("SELECT state, title, source_pr_url AS pr FROM deferred_followups").get() as { state: string; title: string; pr: string | null };
  const issue = { number: 5, url: "u", title: "first", body: "", createdAt: "2026-12-10T00:00:00Z" };
  syncDeferredFollowUps(sync, "o/r", [issue], deferredRevision(all(db)));
  // A second refresh, same millisecond: GitHub now reports the issue closed.
  syncDeferredFollowUps(sync, "o/r", [], deferredRevision(all(db)));
  assert.equal(get().state, "closed", "a same-ms close is not rejected by the preceding sync's write");
  // A third, same millisecond: reopened with a new title.
  syncDeferredFollowUps(sync, "o/r", [{ ...issue, title: "third" }], deferredRevision(all(db)));
  assert.equal(get().state, "open");
  assert.equal(get().title, "third", "a same-ms refresh overwrites the preceding sync's attribution");
  // A filing made during the next read (same ms) is still protected from that snapshot.
  const asOf = deferredRevision(all(db));
  recordDeferredFollowUp(sync, { repo: "o/r", number: 6, url: "u6", title: "filed", sourcePrUrl: null, sourceSha7: null });
  syncDeferredFollowUps(sync, "o/r", [{ ...issue, title: "third" }], asOf);
  assert.equal((db.prepare("SELECT state FROM deferred_followups WHERE issue_number = 6").get() as { state: string }).state, "open");
});

test("#1359 the earliest recognised source header wins over a later backlink in either form", () => {
  const assessorFirst =
    "Deferred from the review of https://github.com/o/r/pull/7 (head `68de21c`). Accepted.\n\nDeferred from https://github.com/o/r/pull/42 at abcdef1\n";
  assert.equal(parseDeferredSource(assessorFirst)?.number, 7);
  const canonicalFirst =
    "Deferred from https://github.com/o/r/pull/7 at 68de21c\n\nDeferred from the review of https://github.com/o/r/pull/42 (head `abcdef1`).\n";
  assert.equal(parseDeferredSource(canonicalFirst)?.number, 7);
});

test("#1359 parseDeferredSource still recognises the legacy round-cap follow-up body", () => {
  const body =
    "<!-- nano-auto-accept-follow-up: o/r#9 abc -->\n" +
    "Residual review findings auto-accepted on https://github.com/o/r/pull/9 after 3 assessment round(s) " +
    "(opt-in `autoAcceptAfterRounds`, issue https://github.com/nanobpm/nano-workforce/issues/1133).\n\n" +
    "Head sha: `68de21c0123456789`\n\n## Findings (verbatim, head-current review)\n\n> Deferred from https://github.com/x/y/pull/1 at 1234567\n";
  assert.deepEqual(parseDeferredSource(body), { prUrl: "https://github.com/o/r/pull/9", repo: "o/r", number: 9, sha7: "68de21c" });
  assert.equal(parseDeferredSource("Residual review findings auto-accepted on https://github.com/o/r/pull/9\n\nno sha"), null);
});

test("#1359 MAX(rev) (run on every write) is served by an index, not a full-table scan", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const plan = db
    .prepare("EXPLAIN QUERY PLAN SELECT COALESCE(MAX(rev), 0) FROM deferred_followups")
    .all()
    .map((r) => String(r.detail))
    .join("\n");
  assert.match(plan, /ix_deferred_followups_rev/);
});
