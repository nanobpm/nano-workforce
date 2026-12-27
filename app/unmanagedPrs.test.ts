// Issue #1223: the unmanaged-PR orphan scan — classification, idempotent re-scans, rate limiting,
// one GitHub call per repo, opt-in auto-adopt, and the SQL store over the real migration.
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { assertEquals } from "#test-assert";
import { isManagedPrRow } from "./unmanagedPrPass.ts";
import {
  autoAdoptDecision,
  autoAdoptPolicy,
  classifyOpenPr,
  deleteUnmanagedRows,
  isMajorBump,
  listUnmanagedRows,
  type OpenPr,
  fetchAllOpenPrPages,
  parseOpenPrsPage,
  parseOpenPrsPayload,
  replaceRepoRows,
  resetUnmanagedScanForTests,
  type SqlSource,
  scanStatuses,
  scanUnmanagedPrs,
  type TrackedIndex,
  toRow,
} from "./unmanagedPrs.ts";

const REPO = "acme/app";

function pr(over: Partial<OpenPr> = {}): OpenPr {
  return {
    number: 1,
    title: "Some change",
    url: "https://github.com/acme/app/pull/1",
    author: "alice",
    authorIsBot: false,
    headRef: "topic",
    body: "",
    labels: [],
    createdAt: "2026-11-01T00:00:00Z",
    isDraft: false,
    mergeable: "MERGEABLE",
    ciState: "SUCCESS",
    ...over,
  };
}

const none: TrackedIndex = { managed: new Set(), known: new Set() };

/** `failOn`: inject a failure on the Nth write whose SQL matches (exercises mid-transaction aborts). */
function memDb(failOn?: { match: RegExp; nth: number }): SqlSource {
  const db = new DatabaseSync(":memory:");
  let hits = 0;
  db.exec(readFileSync(new URL("../db/migrations/168_unmanaged_prs.sql", import.meta.url), "utf8"));
  const coerce = (p: unknown[] = []): SQLInputValue[] => p.map((v) => (v === undefined ? null : (v as SQLInputValue)));
  return {
    async query<T extends object>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...coerce(params)) as T[];
    },
    async exec(sql: string, params?: unknown[]) {
      if (failOn?.match.test(sql) && ++hits === failOn.nth) throw new Error("injected write failure");
      return db.prepare(sql).run(...coerce(params));
    },
    async tx<T>(fn: (t: Pick<SqlSource, "query" | "exec">) => Promise<T>): Promise<T> {
      db.exec("BEGIN");
      try {
        const out = await fn(this);
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

beforeEach(() => resetUnmanagedScanForTests());

test("classification: tracked / orphaned (known, body marker, feature branch) / bot / external", () => {
  const idx: TrackedIndex = { managed: new Set([`${REPO}#1`]), known: new Set([`${REPO}#1`, `${REPO}#2`]) };
  assertEquals(classifyOpenPr(REPO, pr({ number: 1 }), idx), "tracked");
  assertEquals(classifyOpenPr(REPO, pr({ number: 2 }), idx), "orphaned");
  assertEquals(classifyOpenPr(REPO, pr({ number: 3, body: "x\n<!-- nano-agent -->" }), none), "orphaned");
  assertEquals(classifyOpenPr(REPO, pr({ number: 4, headRef: "feat/issue-897" }), none), "orphaned");
  assertEquals(classifyOpenPr(REPO, pr({ number: 5, author: "renovate", authorIsBot: true }), none), "bot");
  assertEquals(classifyOpenPr(REPO, pr({ number: 6, author: "dependabot[bot]" }), none), "bot");
  assertEquals(classifyOpenPr(REPO, pr({ number: 7 }), none), "external");
});

test("major-bump detection and the auto-adopt decision", () => {
  assertEquals(isMajorBump({ title: "chore(deps): update dependency typescript to v6", labels: [] }), true);
  assertEquals(isMajorBump({ title: "fix(deps): update dependency x to v1.2.3", labels: [] }), false);
  assertEquals(isMajorBump({ title: "chore(deps): update x", labels: ["major"] }), true);
  const allowed = new Set<"bot" | "orphaned" | "external">(["bot", "orphaned"]);
  const bot = { author: "renovate", authorIsBot: true };
  assertEquals(autoAdoptDecision("bot", pr({ ...bot, title: "update x to v1.2.3" }), allowed, false), { autoMerge: true });
  assertEquals(autoAdoptDecision("bot", pr({ ...bot, title: "update x to v2" }), allowed, false), { autoMerge: false });
  assertEquals(autoAdoptDecision("orphaned", pr(), allowed, true), { autoMerge: undefined });
  assertEquals(autoAdoptDecision("external", pr(), allowed, false), null);
  assertEquals(autoAdoptDecision("bot", pr({ ...bot, isDraft: true }), allowed, false), null);
  assertEquals(autoAdoptDecision("bot", pr(bot), undefined, false), null);
});

test("an orphaned BOT PR keeps the major-bump safeguard (bot identity, not displayed class)", () => {
  const allowed = new Set<"bot" | "orphaned" | "external">(["bot", "orphaned"]);
  const bot = { author: "renovate", authorIsBot: true };
  assertEquals(autoAdoptDecision("orphaned", pr({ ...bot, title: "update x to v2" }), allowed, true), { autoMerge: false });
  assertEquals(autoAdoptDecision("orphaned", pr({ author: "dependabot[bot]", title: "update x to v1.2.3" }), allowed, true), { autoMerge: true });
});

test("heuristic-only orphans (body marker / branch, no tracking history) are never auto-adopted", () => {
  const allowed = new Set<"bot" | "orphaned" | "external">(["orphaned"]);
  assertEquals(autoAdoptDecision("orphaned", pr({ body: "<!-- nano-agent -->" }), allowed, false), null);
  assertEquals(autoAdoptDecision("orphaned", pr({ headRef: "feat/issue-1" }), allowed, false), null);
});

test("classification and policy match repo identity case-insensitively", () => {
  const idx: TrackedIndex = { managed: new Set([`${REPO.toLowerCase()}#1`]), known: new Set([`${REPO.toLowerCase()}#1`, `${REPO.toLowerCase()}#2`]) };
  assertEquals(classifyOpenPr(REPO.toUpperCase(), pr({ number: 1 }), idx), "tracked");
  assertEquals(classifyOpenPr(REPO.toUpperCase(), pr({ number: 2 }), idx), "orphaned");
  assertEquals(autoAdoptPolicy({ NANO_UNMANAGED_PR_AUTO_ADOPT: "Acme/App=bot" }).has("acme/app"), true);
});

test("auto-adopt policy parses per-repo classes; unset is off", () => {
  assertEquals(autoAdoptPolicy({}).size, 0);
  const p = autoAdoptPolicy({ NANO_UNMANAGED_PR_AUTO_ADOPT: "acme/app=bot, orphaned;bad;x/y=nope;o/r=external" });
  assertEquals([...(p.get("acme/app") ?? [])].sort(), ["bot", "orphaned"]);
  assertEquals(p.has("x/y"), false);
  assertEquals([...(p.get("o/r") ?? [])], ["external"]);
});

test("parses the GraphQL payload and refuses a broken shape", () => {
  const out = parseOpenPrsPayload({
    data: {
      repository: {
        pullRequests: {
          nodes: [{
            number: 9, title: "t", url: "u", headRefName: "h", body: "", createdAt: "c", isDraft: true, mergeable: "CONFLICTING",
            author: { __typename: "Bot", login: "renovate" }, labels: { nodes: [{ name: "deps" }] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
          }],
        },
      },
    },
  });
  assertEquals(out[0].authorIsBot, true);
  assertEquals(out[0].ciState, "FAILURE");
  assertEquals(out[0].labels, ["deps"]);
  let threw = false;
  try {
    parseOpenPrsPayload({ data: {} });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

test("scan: one list call per repo, untracked rows stored, idempotent re-scan, rate-limited", async () => {
  const db = memDb();
  const calls: string[] = [];
  let nowMs = Date.parse("2026-12-14T00:00:00Z");
  const deps = {
    db,
    repos: [REPO, "acme/other"],
    policy: new Map(),
    now: () => nowMs,
    intervalMs: 3_600_000,
    tracked: async () => ({ managed: new Set([`${REPO}#1`]), known: new Set<string>() }),
    adopt: async () => {
      throw new Error("must not adopt without a policy");
    },
    fetch: async (repo: string) => {
      calls.push(repo);
      return repo === REPO ? [pr({ number: 1 }), pr({ number: 2, author: "renovate[bot]" }), pr({ number: 3 })] : [];
    },
  };
  await scanUnmanagedPrs(deps);
  const first = await listUnmanagedRows(db);
  assertEquals(first.map((r) => [r.pr_key, r.classification]), [[`${REPO}#2`, "bot"], [`${REPO}#3`, "external"]]);
  assertEquals(first[0].age_days, 43);
  assertEquals(first[0].draft, null);
  assertEquals(calls, [REPO, "acme/other"]);
  // Within the interval: no GitHub call at all.
  nowMs += 60_000;
  await scanUnmanagedPrs(deps);
  assertEquals(calls.length, 2);
  // After the interval: re-scan converges to the same rows (no duplicates).
  nowMs += 3_600_000;
  await scanUnmanagedPrs(deps);
  assertEquals(calls.length, 4);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#2`, `${REPO}#3`]);
});

test("scan: a failed repo read keeps earlier rows and reports the error; others still scan", async () => {
  const db = memDb();
  let fail = false;
  const deps = {
    db,
    repos: [REPO, "acme/other"],
    policy: new Map(),
    force: true,
    log: () => {},
    tracked: async () => none,
    adopt: async () => undefined,
    fetch: async (repo: string) => {
      if (fail && repo === REPO) throw new Error("rate limited");
      return [pr({ number: repo === REPO ? 5 : 6 })];
    },
  };
  await scanUnmanagedPrs(deps);
  fail = true;
  await scanUnmanagedPrs(deps);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#5`, "acme/other#6"]);
  const st = scanStatuses([REPO, "acme/other", "x/never"]);
  assertEquals(st[0].error, "rate limited");
  assertEquals(st[1].error, null);
  assertEquals(st[2].error, "not scanned yet");
});

test("scan: a PR adopted while GitHub is being read is not re-inserted from the stale index", async () => {
  const db = memDb();
  let adoptedMidScan = false;
  await scanUnmanagedPrs({
    db,
    repos: [REPO],
    policy: new Map(),
    force: true,
    log: () => {},
    tracked: async () => ({ managed: new Set(adoptedMidScan ? [`${REPO}#7`] : []), known: new Set<string>() }),
    adopt: async () => undefined,
    fetch: async () => {
      adoptedMidScan = true; // an operator Adopt lands between the index read and the write
      return [pr({ number: 7 }), pr({ number: 8 })];
    },
  });
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#8`]);
});

test("scan: auto-adopt starts a loop for allowed classes and leaves the rest listed", async () => {
  const db = memDb();
  const adopted: Array<[string, boolean | undefined]> = [];
  await scanUnmanagedPrs({
    db,
    repos: [REPO],
    policy: new Map([[REPO, new Set<"bot" | "orphaned" | "external">(["bot"])]]),
    tracked: async () => none,
    adopt: async (k, m) => {
      adopted.push([k, m]);
    },
    fetch: async () => [
      pr({ number: 1, author: "renovate", authorIsBot: true, title: "update a to v1.2.3" }),
      pr({ number: 2, author: "renovate", authorIsBot: true, title: "update b to v3" }),
      pr({ number: 3 }),
    ],
  });
  assertEquals(adopted, [[`${REPO}#1`, true], [`${REPO}#2`, false]]);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#3`]);
});

test("scan: autoAdopt:false (the GET refresh) is discovery-only — never starts a loop (#1223 review)", async () => {
  const db = memDb();
  await scanUnmanagedPrs({
    db,
    repos: [REPO],
    force: true,
    autoAdopt: false,
    policy: new Map([[REPO, new Set<"bot" | "orphaned" | "external">(["bot", "external"])]]),
    tracked: async () => none,
    adopt: async () => {
      throw new Error("a discovery-only refresh must not adopt");
    },
    fetch: async () => [pr({ number: 1, author: "renovate", authorIsBot: true, title: "update a to v1.2.3" }), pr({ number: 3 })],
  });
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#1`, `${REPO}#3`]);
});

test("scan: a discovery-only refresh neither stamps the interval nor is joined by an auto-adopt pass (#1223 review)", async () => {
  const db = memDb();
  const policy = new Map([[REPO, new Set<"bot" | "orphaned" | "external">(["bot"])]]);
  const bot = () => [pr({ number: 1, author: "renovate", authorIsBot: true, title: "update a to v1.2.3" })];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const adopted: string[] = [];
  const discovery = scanUnmanagedPrs({
    db,
    repos: [REPO],
    force: true,
    autoAdopt: false,
    policy,
    tracked: async () => none,
    adopt: async () => {
      throw new Error("discovery must not adopt");
    },
    fetch: async () => {
      await gate;
      return bot();
    },
  });
  const poller = scanUnmanagedPrs({
    db,
    repos: [REPO],
    policy,
    intervalMs: 3_600_000,
    tracked: async () => none,
    adopt: async (k) => {
      adopted.push(k);
    },
    fetch: async () => bot(),
  });
  release();
  await Promise.all([discovery, poller]);
  assertEquals(adopted, [`${REPO}#1`]);
  // A lone discovery refresh must not push back the next default (auto-adopting) pass.
  resetUnmanagedScanForTests();
  const adopted2: string[] = [];
  await scanUnmanagedPrs({ db, repos: [REPO], force: true, autoAdopt: false, policy, tracked: async () => none, adopt: async () => {}, fetch: async () => bot() });
  await scanUnmanagedPrs({
    db,
    repos: [REPO],
    policy,
    intervalMs: 3_600_000,
    tracked: async () => none,
    adopt: async (k) => {
      adopted2.push(k);
    },
    fetch: async () => bot(),
  });
  assertEquals(adopted2, [`${REPO}#1`]);
});

test("open-PR listing walks every page and fails closed on a truncated/cursorless page", async () => {
  const page = (n: number, next: string | null) => ({
    data: { repository: { pullRequests: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: [{ number: n }] } } },
  });
  const seen: (string | null)[] = [];
  const all = await fetchAllOpenPrPages(async (after) => {
    seen.push(after);
    return after === null ? page(1, "c1") : page(2, null);
  });
  assertEquals(all.map((p) => p.number), [1, 2]);
  assertEquals(seen, [null, "c1"]);
  let threw = false;
  try {
    parseOpenPrsPage({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: true }, nodes: [] } } } });
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
  threw = false;
  try {
    await fetchAllOpenPrPages(async () => page(1, "again"));
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

test("managed is defined positively: dead-loop rows (dismissed orphan, failed, cancelled, abandoned) are not managed", () => {
  for (const s of ["converging", "waiting_review", "escalated", "merging", "converged"]) assertEquals(isManagedPrRow({ derived_status: s, process_key: "PI" }), true);
  for (const s of ["abandoned", "failed", "cancelled", "merged", "orphaned", "", "weird"]) assertEquals(isManagedPrRow({ derived_status: s, process_key: "PI" }), false);
  // A partial enrollment (createInstance failed) holds an active status but no instance: not managed.
  for (const k of [null, undefined, ""]) assertEquals(isManagedPrRow({ derived_status: "converging", process_key: k }), false);
  assertEquals(isManagedPrRow({ derived_status: "converged", process_key: null }), true, "converged needs no live instance");
});

test("bot detection matches exact known handles, never a prefix", () => {
  for (const author of ["renovate-contributor", "dependabot-fan", "github-actions-user", "renovatebot"]) {
    assertEquals(classifyOpenPr(REPO, pr({ number: 9, author, authorIsBot: false }), none), "external", author);
  }
  for (const author of ["renovate", "Dependabot", "github-actions", "someapp[bot]"]) {
    assertEquals(classifyOpenPr(REPO, pr({ number: 9, author, authorIsBot: false }), none), "bot", author);
  }
});

test("isMajorBump fails closed: only a positively non-major update may auto-merge", () => {
  assertEquals(isMajorBump({ title: "Bump example from 1.9.0 to 2.0.0", labels: ["dependencies"] }), true);
  assertEquals(isMajorBump({ title: "Bump example from 1.9.0 to 1.10.0", labels: ["dependencies"] }), false);
  assertEquals(isMajorBump({ title: "Bump example from v2.0.0 to v3.1.0", labels: ["patch"] }), true, "from/to beats a label");
  assertEquals(isMajorBump({ title: "chore(deps): update lockfile", labels: [] }), true, "ambiguous -> converge-only");
  assertEquals(isMajorBump({ title: "chore(deps): update lockfile", labels: ["minor"] }), false);
});

test("scan: rows of repos no longer watched are pruned (an empty watched set clears all)", async () => {
  const db = memDb();
  const base = { db, policy: new Map(), tracked: async () => none, adopt: async () => undefined, force: true };
  await scanUnmanagedPrs({ ...base, repos: [REPO, "acme/gone"], fetch: async () => [pr({ number: 5 })] });
  assertEquals((await db.query<{ n: number }>("SELECT count(*) AS n FROM unmanaged_prs"))[0].n, 2);
  await scanUnmanagedPrs({ ...base, repos: ["ACME/App"], fetch: async () => [pr({ number: 5 })] });
  assertEquals((await db.query<{ repo: string }>("SELECT repo FROM unmanaged_prs")).map((r) => r.repo), ["ACME/App"]);
  await scanUnmanagedPrs({ ...base, repos: [], fetch: async () => [] });
  assertEquals((await db.query<{ n: number }>("SELECT count(*) AS n FROM unmanaged_prs"))[0].n, 0);
});

// Issue #1234: the scan's per-repo replace is multi-row (DELETE + N INSERTs) — a failure between the
// writes must roll back to the PREVIOUS rows, never leave the repo's list emptied or half-written.
test("replaceRepoRows is atomic: a failure between the writes keeps the previous rows (#1234)", async () => {
  const db = memDb({ match: /^INSERT/, nth: 3 });
  const now = Date.parse("2026-01-10T00:00:00Z");
  await replaceRepoRows(db, REPO, [toRow(REPO, pr({ number: 1 }), "external", now)]);
  let failed = false;
  try {
    await replaceRepoRows(db, REPO, [toRow(REPO, pr({ number: 2 }), "external", now), toRow(REPO, pr({ number: 3 }), "external", now)]);
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.number), [1]);
});

test("scan: a failed row write keeps the repo's earlier rows and records the error (#1234)", async () => {
  const db = memDb({ match: /^INSERT/, nth: 2 });
  const fetch = async () => [pr({ number: 7 })];
  await scanUnmanagedPrs({ db, tracked: async () => none, adopt: async () => {}, fetch, repos: [REPO], policy: new Map(), log: () => {} });
  resetUnmanagedScanForTests();
  await scanUnmanagedPrs({ db, tracked: async () => none, adopt: async () => {}, fetch: async () => [pr({ number: 8 })], repos: [REPO], policy: new Map(), log: () => {} });
  assertEquals((await listUnmanagedRows(db)).map((r) => r.number), [7]);
  assertEquals(scanStatuses([REPO])[0].error, "injected write failure");
});

test("deleteUnmanagedRows drops every key variant in one statement (#1234)", async () => {
  const db = memDb();
  const now = Date.parse("2026-01-10T00:00:00Z");
  await replaceRepoRows(db, REPO, [toRow(REPO, pr({ number: 1 }), "external", now), toRow(REPO, pr({ number: 2 }), "external", now)]);
  await deleteUnmanagedRows(db, [`${REPO.toUpperCase()}#1`, `${REPO}#1`]);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.number), [2]);
});

test("#1379 scan: a released/operator-cancelled orphan is never auto-adopted (stays listed)", async () => {
  const db = memDb();
  const adopted: string[] = [];
  await scanUnmanagedPrs({
    db,
    repos: [REPO],
    policy: new Map([[REPO, new Set(["orphaned" as const])]]),
    force: true,
    log: () => {},
    tracked: async () => ({ managed: new Set<string>(), known: new Set([`${REPO}#7`, `${REPO}#8`]), released: new Set([`${REPO}#7`]) }),
    adopt: async (k: string) => {
      adopted.push(k);
      throw new Error("not really");
    },
    fetch: async () => [pr({ number: 7 }), pr({ number: 8 })],
  });
  assertEquals(adopted, [`${REPO}#8`]);
  assertEquals((await listUnmanagedRows(db)).map((r) => r.pr_key), [`${REPO}#7`, `${REPO}#8`]);
});
