// Unit coverage for the `staged` delivery-graph proposal aggregate (app/deliveryGraphProposals.ts,
// ADR 0005 Decision 7, issue #460). Two layers: the PURE helpers (logical key, TTL horizon, expiry,
// review-url, row builder) tested in isolation, and the I/O (`stageProposal` supersede-by-logical-key
// + idempotent re-stage; `getStagedProposal` staged-and-live gate; `markProposalDispatched`) exercised
// against the REAL provisioned SQLite data layer so the raw supersede UPDATE is validated, not modelled.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  buildProposalRow,
  DELIVERY_PROPOSAL_TTL_MS,
  deliveryGraphProposals,
  getStagedProposal,
  isLiveStaged,
  isProposalExpired,
  listStagedProposals,
  markProposalDismissed,
  markProposalDispatched,
  markProposalExpired,
  markProposalUndispatched,
  proposalExpiry,
  proposalLogicalKey,
  proposalReviewUrl,
  stageProposal,
  sweepExpiredProposals,
} from "./deliveryGraphProposals.ts";
import { publicBaseUrl } from "./blackboard.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-dgprop-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const row = (over: Partial<Parameters<typeof buildProposalRow>[0]> = {}) =>
  buildProposalRow({
    digest: "d1",
    logicalKey: "runbook",
    title: "runbook",
    graphJson: JSON.stringify({ name: "runbook", nodes: [] }),
    preview: { diagram: "flowchart", sideEffects: [], humanNodes: [] },
    nodeCount: 1,
    humanNodeCount: 0,
    sideEffectCount: 0,
    sideEffecting: false,
    ...over,
  });

// ── pure helpers ──────────────────────────────────────────────────────────────
test("proposalLogicalKey: a non-blank name wins; a blank/absent name falls back to the digest", () => {
  assertEquals(proposalLogicalKey("runbook", "dX"), "runbook");
  assertEquals(proposalLogicalKey("  runbook  ", "dX"), "runbook");
  assertEquals(proposalLogicalKey("", "dX"), "dX");
  assertEquals(proposalLogicalKey("   ", "dX"), "dX");
  assertEquals(proposalLogicalKey(null, "dX"), "dX");
  assertEquals(proposalLogicalKey(undefined, "dX"), "dX");
});

test("proposalExpiry: is createdAt + TTL; a corrupt createdAt anchors to now", () => {
  const created = "2024-01-01T00:00:00.000Z";
  assertEquals(proposalExpiry(created), new Date(Date.parse(created) + DELIVERY_PROPOSAL_TTL_MS).toISOString());
  const now = Date.now();
  const fallback = Date.parse(proposalExpiry("not-a-date"));
  assert(Math.abs(fallback - (now + DELIVERY_PROPOSAL_TTL_MS)) < 5000);
});

test("isProposalExpired: past → true, future → false, blank/corrupt → true (fail-closed)", () => {
  const at = new Date("2024-06-01T00:00:00.000Z");
  assertEquals(isProposalExpired("2024-05-31T23:59:59.000Z", at), true);
  assertEquals(isProposalExpired("2024-06-01T00:00:01.000Z", at), false);
  assertEquals(isProposalExpired(at.toISOString(), at), true); // at the horizon = expired
  assertEquals(isProposalExpired(null, at), true);
  assertEquals(isProposalExpired("", at), true);
  assertEquals(isProposalExpired("garbage", at), true);
});

test("isLiveStaged: the ONE liveness predicate — only a `staged`, not-yet-expired row is live (#608)", () => {
  const at = new Date("2024-06-01T00:00:00.000Z");
  const live = row({ createdAt: "2024-05-31T23:00:00.000Z" }); // staged, TTL a day out → live
  assertEquals(isLiveStaged(live, at), true);
  // A future-created staged row is trivially live too (TTL further out).
  assertEquals(isLiveStaged(row(), new Date()), true);
  // Every non-`staged` status is NOT live, regardless of TTL.
  for (const status of ["superseded", "dispatched", "expired", "dismissed"] as const) {
    assertEquals(isLiveStaged({ ...live, status }, at), false);
  }
  // A `staged` row whose TTL has elapsed is NOT live (mirrors isProposalExpired, fail-closed).
  assertEquals(isLiveStaged({ ...live, expires_at: "2024-05-30T00:00:00.000Z" }, at), false);
  assertEquals(isLiveStaged({ ...live, expires_at: "" }, at), false);
});

test("proposalReviewUrl: a navigational deep-link to the cockpit page — NOT a dispatch endpoint", () => {
  const url = proposalReviewUrl("abc123", "https://cockpit.example");
  assertEquals(url, "https://cockpit.example/app/pages/delivery-graphs#proposal-abc123");
  assert(!/\/actions\//.test(url), "reviewUrl points at a page, never an API action");
});

test("proposalReviewUrl: with no base falls back to publicBaseUrl() — the text-ingress (no request) path (#577)", () => {
  // The staging text-ingress path has no HTTP request to derive an origin from, so the default base
  // must stay the deployment-wide NANO_WORKFORCE_BASE_URL via publicBaseUrl().
  assertEquals(proposalReviewUrl("abc123"), `${publicBaseUrl()}/app/pages/delivery-graphs#proposal-abc123`);
});

test("buildProposalRow: stamps status staged, boolean→0/1, and TTL from createdAt", () => {
  const r = row({ sideEffecting: true, createdAt: "2024-01-01T00:00:00.000Z" });
  assertEquals(r.status, "staged");
  assertEquals(r.side_effecting, 1);
  assertEquals(r.created_at, "2024-01-01T00:00:00.000Z");
  assertEquals(r.expires_at, proposalExpiry("2024-01-01T00:00:00.000Z"));
});

// ── I/O: stage / supersede / get / dispatch ────────────────────────────────────
test("#1189 review stageProposal: reports the stage_seq THIS write took — every re-stage of a digest gets a new one", async () => {
  await withData(async (data) => {
    const a = await stageProposal(data, row());
    const b = await stageProposal(data, row());
    assert(a.writtenSeq > 0, "a real seq is assigned");
    assert(b.writtenSeq > a.writtenSeq, "a re-stage of the same digest takes a strictly newer seq");
    assertEquals(b.writtenSeq, (await getStagedProposal(data, "d1"))?.stage_seq);
  });
});

test("stageProposal: stages a proposal that getStagedProposal then returns as live", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    const live = await getStagedProposal(data, "d1");
    assert(live);
    assertEquals(live?.status, "staged");
  });
});

test("stageProposal: a re-stage of an identical, STILL-LIVE digest is idempotent — one row, created_at (TTL anchor) preserved", async () => {
  await withData(async (data) => {
    const firstStage = new Date().toISOString(); // live: expires_at is in the future
    await stageProposal(data, row({ createdAt: firstStage }));
    await stageProposal(data, row({ createdAt: "2030-01-01T00:00:00.000Z" })); // a later re-stage
    const rows = await deliveryGraphProposals(data).all();
    assertEquals(rows.length, 1);
    assertEquals(rows[0].created_at, firstStage); // first (live) stage wins the TTL anchor
  });
});

test("stageProposal: a re-stage of an EXPIRED digest RE-ANCHORS the TTL so it is dispatchable again", async () => {
  await withData(async (data) => {
    // First stage long ago so its TTL has already elapsed (expires_at is in the past).
    await stageProposal(data, row({ createdAt: "2024-01-01T00:00:00.000Z" }));
    assertEquals(await getStagedProposal(data, "d1"), null); // aged out — not dispatchable

    await stageProposal(data, row({ createdAt: "2030-01-01T00:00:00.000Z" })); // re-propose the same bytes
    const rows = await deliveryGraphProposals(data).all();
    assertEquals(rows.length, 1);
    // The stale created_at must NOT be reused (that would keep expires_at in the past); the re-stage
    // re-anchors the TTL to now, so the re-proposed digest is genuinely live and dispatchable again.
    assert(!isProposalExpired(rows[0].expires_at), "re-staged expired proposal must have a future TTL");
    const live = await getStagedProposal(data, "d1");
    assert(live, "a re-staged (previously expired) proposal is dispatchable again");
    assertEquals(live?.status, "staged");
  });
});

test("stageProposal: a re-stage derives the TTL from the row COMMITTED at write time, so a stale caller cannot clobber a concurrently re-anchored live proposal back to an expired horizon (issue #778 review — thread :247)", async () => {
  await withData(async (data) => {
    const table = deliveryGraphProposals(data);
    // Model the committed state a CONCURRENT re-stage left behind: digest d1 is LIVE with a FRESH TTL
    // (`expires_at` far in the future) but its `created_at` anchor is old — exactly the row a rival stage
    // produced when it re-anchored the TTL. The stale caller below prepared its write from an EARLIER read
    // and now commits LAST (grabbing the newest `stage_seq`). The pre-transaction snapshot bug recomputed
    // `expires_at` from the stale `created_at` (`created_at + TTL`, long past), so the last writer resurrected
    // an EXPIRED horizon over the fresh one and left the newest-`stage_seq` row non-dispatchable. The TTL must
    // instead be derived from the row as committed AT WRITE TIME, inside the same atomic fence as `stage_seq`.
    const seed = row({ digest: "d1", createdAt: "2020-01-01T00:00:00.000Z" });
    seed.expires_at = "2999-01-01T00:00:00.000Z"; // fresh TTL a concurrent re-anchor committed
    seed.stage_seq = 1;
    await table.insert(seed);

    await stageProposal(data, row({ digest: "d1", createdAt: "2020-01-01T00:00:00.000Z" }));

    const after = await table.get("d1");
    assert(after, "the re-staged row must still exist");
    assert(
      !isProposalExpired(after?.expires_at),
      "a re-stage must not clobber a live proposal's fresh TTL with an expired horizon recomputed from a stale created_at snapshot",
    );
    const live = await getStagedProposal(data, "d1");
    assert(live, "the re-staged live proposal remains dispatchable");
    assertEquals(live?.status, "staged");
  });
});

test("stageProposal: a new digest for the SAME logical key supersedes the prior staged proposal", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1" }));
    await stageProposal(data, row({ digest: "d2" })); // same logical_key "runbook", new digest
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "superseded");
    assertEquals((await deliveryGraphProposals(data).get("d2"))?.status, "staged");
    // The superseded digest is no longer live/dispatchable.
    assertEquals(await getStagedProposal(data, "d1"), null);
    assert(await getStagedProposal(data, "d2"));
  });
});

test("stageProposal: proposals with DIFFERENT logical keys coexist — supersede is scoped per logical graph", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1", logicalKey: "runbook-a" }));
    await stageProposal(data, row({ digest: "d2", logicalKey: "runbook-b" }));
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "staged");
    assertEquals((await deliveryGraphProposals(data).get("d2"))?.status, "staged");
  });
});

// ── StageOutcome visibility (issue #740) ────────────────────────────────────────────────────────
test("stageProposal outcome: a FIRST stage reports nothing superseded and no live siblings", async () => {
  await withData(async (data) => {
    const outcome = await stageProposal(data, row({ digest: "d1" }));
    assertEquals(outcome.row.digest, "d1");
    assertEquals(outcome.superseded, []);
    assertEquals(outcome.siblingsStaged, 0);
  });
});

test("stageProposal outcome: a same-logical-key re-stage reports the retired digest in `superseded`", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1" }));
    const outcome = await stageProposal(data, row({ digest: "d2" })); // same logical_key "runbook"
    assertEquals(outcome.row.digest, "d2");
    assertEquals(outcome.superseded, ["d1"], "the prior same-key staged digest was retired");
    assertEquals(outcome.siblingsStaged, 0, "no OTHER-logical-key live proposal exists");
  });
});

test("stageProposal outcome: an idempotent re-stage of the SAME live digest supersedes nothing", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1", createdAt: "2999-01-01T00:00:00.000Z" }));
    const outcome = await stageProposal(data, row({ digest: "d1", createdAt: "2999-01-01T00:00:00.000Z" }));
    assertEquals(outcome.row.digest, "d1");
    assertEquals(outcome.superseded, [], "re-staging the identical live digest retires nothing");
    assertEquals(outcome.siblingsStaged, 0);
  });
});

test("stageProposal outcome: an orphan sibling under a DIFFERENT logical key is counted in `siblingsStaged`", async () => {
  await withData(async (data) => {
    // The footgun: a renamed graph stages under a new logical key without superseding the old one.
    await stageProposal(data, row({ digest: "d1", logicalKey: "runbook-old" }));
    const outcome = await stageProposal(data, row({ digest: "d2", logicalKey: "runbook-new" }));
    assertEquals(outcome.row.digest, "d2");
    assertEquals(outcome.superseded, [], "a different logical key supersedes nothing");
    assertEquals(outcome.siblingsStaged, 1, "the still-live orphan under the old key is visible");
  });
});

test("stageProposal: the LATER stage wins even when the wall clock steps BACKWARDS between stages — supersede order is the monotonic `stage_seq`, never `updated_at` (issue #795)", async (t) => {
  await withData(async (data) => {
    const table = deliveryGraphProposals(data);
    // A wall-clock regression (NTP step, VM clock skew under a loaded full-suite run) between two
    // stages stamps the LATER stage with an EARLIER `updated_at`. Ordering on `updated_at` would then
    // keep the older proposal live and supersede the newer one — the intermittent
    // 'staged' vs 'superseded' failure of #795. Write order (`stage_seq`) must decide.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-06-01T00:00:01.000Z") });
    await stageProposal(data, row({ digest: "d1" }));
    t.mock.timers.setTime(Date.parse("2025-06-01T00:00:00.000Z"));
    await stageProposal(data, row({ digest: "d2" }));
    assertEquals((await table.get("d1"))?.status, "superseded", "the earlier stage is superseded");
    assertEquals((await table.get("d2"))?.status, "staged", "the later stage is the live proposal");
  });
});

test("stageProposal: reconciles to EXACTLY ONE live proposal — a stage whose reconcile finds several live siblings (an interleaved double-stage) leaves neither zero nor two", async () => {
  await withData(async (data) => {
    const table = deliveryGraphProposals(data);
    // Two staged siblings for logical_key "runbook" are ALREADY both live — the state an interleaving of
    // concurrent stages could leave behind under an "only-flip-rows-older-than-me" pass.
    const a = row({ digest: "d1" });
    a.stage_seq = 5;
    await table.insert(a);
    const b = row({ digest: "d2" });
    b.stage_seq = 9;
    await table.insert(b);
    // The next stage's order-independent reconcile must retire BOTH (an unordered supersede-all would
    // also flip the new row, leaving ZERO) and keep exactly the newest-written (`stage_seq`) row live.
    const outcome = await stageProposal(data, row({ digest: "d3" }));
    assertEquals((await table.get("d1"))?.status, "superseded");
    assertEquals((await table.get("d2"))?.status, "superseded");
    assertEquals((await table.get("d3"))?.status, "staged");
    assertEquals([...outcome.superseded].sort(), ["d1", "d2"]);
    const stillStaged = (await table.all()).filter((r) => r.status === "staged" && r.logical_key === "runbook");
    assertEquals(stillStaged.length, 1, "exactly one live proposal per logical graph");
  });
});

test("stageProposal: a RE-STAGE wins a same-millisecond `updated_at` tie over an untouched sibling — the monotonic `stage_seq` reflects the re-stage that a frozen `rowid` does not (issue #778 review — thread :245)", async (t) => {
  await withData(async (data) => {
    const table = deliveryGraphProposals(data);
    // Freeze wall-clock time so every `now()` inside `stageProposal` stamps the SAME `updated_at`,
    // reproducing the same-millisecond concurrent-stage race deterministically (only the `Date` API is
    // mocked, so async DB I/O on real timers is unaffected).
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-06-01T00:00:00.000Z") });
    // Two staged siblings under logical_key "runbook", both stamped the frozen instant. d2 is staged
    // AFTER d1, so it is (correctly) the live winner and d1 is superseded — `rowid` and `stage_seq` agree
    // so far (insertion order == stage order).
    await stageProposal(data, row({ digest: "d1" }));
    await stageProposal(data, row({ digest: "d2" }));
    assertEquals((await table.get("d1"))?.status, "superseded");
    assertEquals((await table.get("d2"))?.status, "staged");
    // Now RE-STAGE d1 (an UPDATE) at the SAME frozen instant. This is the newest write, so it MUST become
    // the sole live proposal. But a re-stage is an `UPDATE`: d1's `rowid` stays frozen BELOW d2's, so the
    // old `rowid` tie-break wrongly keeps d2 live and leaves the just-re-staged d1 superseded. The
    // monotonic `stage_seq` (reassigned MAX+1 on every write, including this re-stage) advances past d2,
    // so the reconcile correctly makes d1 live and supersedes d2.
    await stageProposal(data, row({ digest: "d1" }));
    assertEquals(
      (await table.get("d1"))?.status,
      "staged",
      "the just-re-staged digest must be the live proposal, even against an untouched higher-rowid sibling",
    );
    assertEquals((await table.get("d2"))?.status, "superseded", "the untouched older sibling is superseded by the re-stage");
    const live = (await table.all()).filter((r) => r.status === "staged" && r.logical_key === "runbook");
    assertEquals(live.length, 1, "exactly one live proposal per logical graph after the re-stage");
    assertEquals(live[0]?.digest, "d1", "the re-staged digest wins the same-`updated_at` tie");
  });
});

test("stageProposal: assigns `stage_seq` ATOMICALLY in the write — a fresh stage is strictly > 0 and monotonic, so there is never a DEFAULT-0 window a concurrent reconcile could mis-order (issue #778 review — thread :237/:239)", async () => {
  await withData(async (data) => {
    const seqOf = async (digest: string): Promise<number> => {
      const rows = await data.open().query<{ stage_seq: number }>(
        `SELECT "stage_seq" FROM "delivery_graph_proposals" WHERE "digest" = ?`,
        [digest],
      );
      return rows.length ? Number(rows[0].stage_seq) : -1;
    };
    // A first stage: the seq is assigned in the INSERT itself (MAX+1), never left at the column DEFAULT 0.
    await stageProposal(data, row({ digest: "d1", logicalKey: "k-a" }));
    const s1 = await seqOf("d1");
    assert(s1 > 0, `a fresh stage carries a strictly-positive stage_seq (atomic, no 0 window): ${s1}`);
    // A second, independent stage is strictly greater — the monotonic secondary ordering.
    await stageProposal(data, row({ digest: "d2", logicalKey: "k-b" }));
    assert((await seqOf("d2")) > s1, "a later stage's seq is strictly greater");
    // A RE-STAGE (UPDATE) also advances the seq — it is reassigned on every write, not frozen like rowid.
    await stageProposal(data, row({ digest: "d1", logicalKey: "k-a" }));
    assert((await seqOf("d1")) > (await seqOf("d2")), "a re-stage advances stage_seq past every prior write");
  });
});

test("stageProposal outcome: `row` is RE-READ after the write — it carries the persisted `stage_seq`, not the never-written `0` placeholder", async () => {
  await withData(async (data) => {
    const table = deliveryGraphProposals(data);
    const outcome = await stageProposal(data, row({ digest: "d1" }));
    assertEquals(outcome.row.digest, "d1");
    assert(outcome.row.stage_seq > 0, "the returned row reflects what is actually persisted");
    assertEquals(outcome.row.stage_seq, (await table.get("d1"))?.stage_seq);
    assertEquals(outcome.row.status, (await table.get("d1"))?.status);
  });
});

test("getStagedProposal: an EXPIRED staged proposal is not live", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    const past = new Date(Date.now() - 1000);
    // Query from a time AFTER its TTL horizon.
    const future = new Date(Date.now() + DELIVERY_PROPOSAL_TTL_MS + 1000);
    assert(await getStagedProposal(data, "d1", past));
    assertEquals(await getStagedProposal(data, "d1", future), null);
  });
});

test("markProposalDispatched: a dispatched proposal is no longer live", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    await markProposalDispatched(data, "d1");
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
    assertEquals(await getStagedProposal(data, "d1"), null);
  });
});

test("markProposalDispatched: flipping a live `staged` row returns true; an already-terminal (dispatched) row returns false (guarded, mirrors markProposalDismissed/Expired)", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    assertEquals(await markProposalDispatched(data, "d1"), true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
    // A second consume of the same digest (already dispatched) must no-op and report the lost race.
    assertEquals(await markProposalDispatched(data, "d1"), false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("markProposalDispatched: a concurrent RE-STAGE (bumping stage_seq) after the dispatch snapshot makes the seq-guarded mark a no-op — the newer, never-launched graph stays `staged` (#778 review)", async () => {
  await withData(async (data) => {
    // Dispatch snapshots the proposal's stage_seq when it loads the row.
    await stageProposal(data, row());
    const snapshot = await getStagedProposal(data, "d1");
    assert(snapshot, "the freshly staged proposal is live");
    const snapSeq = snapshot.stage_seq;
    // A concurrent re-stage overwrites the SAME digest in place with a newer graph (two credential-
    // differing graphs share a semantic digest), bumping stage_seq past the dispatch's snapshot.
    await stageProposal(data, row());
    const reStaged = await deliveryGraphProposals(data).get("d1");
    assert(reStaged && reStaged.stage_seq > snapSeq, "the re-stage bumped stage_seq past the snapshot");
    // The dispatch marks with the STALE snapshot seq → the `stage_seq` guard fails → no row flips, so the
    // newer graph is NOT retired to `dispatched`; it stays `staged` for its own dispatch.
    assertEquals(await markProposalDispatched(data, "d1", snapSeq), false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "staged");
    // Marking with the CURRENT seq consumes it as normal.
    assertEquals(await markProposalDispatched(data, "d1", reStaged.stage_seq), true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("stageProposal: two concurrent FIRST stages of the SAME digest do NOT primary-key-conflict — the raced insert collapses into an idempotent UPSERT (#778 review — thread :245)", async () => {
  await withData(async (data) => {
    // Reproduce the race deterministically: our stage reads `existing = null` (no row yet), then — in the
    // window BEFORE our transaction commits — a COMPETING first-stage of the same digest lands its row.
    // The old read-then-branch INSERT would make our write hit a UNIQUE(digest) conflict and THROW,
    // dropping our reconcile; the `ON CONFLICT("digest") DO UPDATE` upsert must instead collapse it.
    let injected = false;
    const racyData = new Proxy(data, {
      get(target, prop) {
        if (prop === "open") {
          return () => {
            const src = target.open();
            return new Proxy(src, {
              get(s, p) {
                if (p === "tx") {
                  return async (fn: (t: unknown) => Promise<void>) => {
                    if (!injected) {
                      injected = true;
                      // A competing first-stage (another writer) commits its row before ours does. It is
                      // written as an autocommit INSERT on the raw connection: we are already holding the
                      // process-wide serialTx slot (#1210), so a nested stageProposal would queue behind us.
                      const c = row();
                      await s.exec(
                        `INSERT INTO "delivery_graph_proposals" ("digest", "logical_key", "title", "graph", "preview", "node_count", "human_node_count", "side_effect_count", "side_effecting", "status", "created_at", "updated_at", "expires_at", "stage_seq") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
                        [c.digest, c.logical_key, c.title, c.graph, c.preview, c.node_count, c.human_node_count, c.side_effect_count, c.side_effecting, c.status, c.created_at, c.updated_at, c.expires_at],
                      );
                    }
                    // @ts-expect-error the wrapped tx forwards the original callback unchanged
                    return s.tx(fn);
                  };
                }
                const v = Reflect.get(s, p, s);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    // Must NOT throw despite our `existing = null` read racing the competitor's committed insert.
    await stageProposal(racyData as DataLayer, row());
    assert(injected, "the competing first-stage should have fired");
    const finalRow = await deliveryGraphProposals(data).get("d1");
    assert(finalRow, "exactly one row exists for the digest");
    assertEquals(finalRow.status, "staged");
    // The upsert collapsed onto the competitor's row (an UPDATE, not a second INSERT), so stage_seq
    // advanced past the competitor's — proving no PK conflict and a single reconciled row.
    assert(finalRow.stage_seq >= 2, `the raced insert collapsed into an upsert (stage_seq advanced): ${finalRow.stage_seq}`);
    assertEquals((await listStagedProposals(data)).length, 1);
  });
});

test("sweepExpiredProposals: flips aged-out staged proposals to `expired` so they drop out of the cockpit grid", async () => {
  await withData(async (data) => {
    // Two staged proposals with different logical keys so neither supersedes the other.
    await stageProposal(data, row({ digest: "d1", logicalKey: "a", createdAt: "2024-01-01T00:00:00.000Z" }));
    await stageProposal(data, row({ digest: "d2", logicalKey: "b" }));
    // Sweep from a time past d1's TTL horizon but before d2's.
    const at = new Date(Date.parse("2024-01-01T00:00:00.000Z") + DELIVERY_PROPOSAL_TTL_MS + 1000);
    const swept = await sweepExpiredProposals(data, at);
    assertEquals(swept, 1);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "expired");
    assertEquals((await deliveryGraphProposals(data).get("d2"))?.status, "staged");
    // Idempotent: a re-sweep at the same instant flips nothing more.
    assertEquals(await sweepExpiredProposals(data, at), 0);
  });
});

test("sweepExpiredProposals: leaves superseded/dispatched proposals untouched (only `staged` is swept)", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1", createdAt: "2024-01-01T00:00:00.000Z" }));
    await markProposalDispatched(data, "d1");
    const at = new Date(Date.parse("2024-01-01T00:00:00.000Z") + DELIVERY_PROPOSAL_TTL_MS + 1000);
    assertEquals(await sweepExpiredProposals(data, at), 0);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("sweepExpiredProposals: a dispatch racing between the read and the write is NOT clobbered back to `expired`", async () => {
  await withData(async (data) => {
    // One aged-out staged proposal — the sweep's `find()` will see it as `staged`.
    await stageProposal(data, row({ digest: "d1", createdAt: "2024-01-01T00:00:00.000Z" }));
    const at = new Date(Date.parse("2024-01-01T00:00:00.000Z") + DELIVERY_PROPOSAL_TTL_MS + 1000);

    // Wrap the data layer so that, in the window between the sweep's `find()` and its per-row guarded
    // `exec`, the operator dispatches the proposal (status: staged -> dispatched). A blind
    // update-by-key would clobber that dispatch back to `expired`; the guarded UPDATE
    // (`WHERE status='staged'`) must instead no-op and leave the row `dispatched`.
    let raced = false;
    const racyData = new Proxy(data, {
      get(target, prop, receiver) {
        if (prop === "open") {
          return () => {
            const src = target.open();
            return new Proxy(src, {
              get(s, p) {
                if (p === "exec") {
                  return async (sql: string, params?: unknown[]) => {
                    if (!raced) {
                      raced = true;
                      await markProposalDispatched(data, "d1");
                    }
                    return s.exec(sql, params);
                  };
                }
                const v = Reflect.get(s, p, s);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const swept = await sweepExpiredProposals(racyData as DataLayer, at);
    assert(raced, "the racing dispatch should have fired");
    assertEquals(swept, 0);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("sweepExpiredProposals: a re-stage racing between the read and the write is NOT expired — the `stage_seq` guard no-ops the stale flip so the fresh revision survives (#778 review — thread deliveryGraphProposals.ts:417)", async () => {
  await withData(async (data) => {
    const seqOf = async (digest: string): Promise<number> => {
      const rows = await data.open().query<{ stage_seq: number }>(`SELECT "stage_seq" FROM "delivery_graph_proposals" WHERE "digest" = ?`, [digest]);
      return rows.length ? Number(rows[0].stage_seq) : -1;
    };
    // One aged-out staged proposal — the sweep's `find()` will see it as `staged` at revision seq0.
    await stageProposal(data, row({ digest: "d1", createdAt: "2024-01-01T00:00:00.000Z" }));
    const seq0 = await seqOf("d1");
    const at = new Date(Date.parse("2024-01-01T00:00:00.000Z") + DELIVERY_PROPOSAL_TTL_MS + 1000);

    // Wrap the data layer so that, in the window between the sweep's `find()` and its per-row guarded
    // `exec`, a concurrent RE-STAGE overwrites d1 in place with a fresh, future-TTL revision (bumping
    // stage_seq past seq0). A blind `WHERE digest=? AND status='staged'` flip would expire that never-swept
    // fresh revision; the `stage_seq`-guarded UPDATE must instead no-op and leave the row live `staged`.
    let raced = false;
    const racyData = new Proxy(data, {
      get(target, prop, receiver) {
        if (prop === "open") {
          return () => {
            const src = target.open();
            return new Proxy(src, {
              get(s, p) {
                if (p === "exec") {
                  return async (sql: string, params?: unknown[]) => {
                    if (!raced) {
                      raced = true;
                      await stageProposal(data, row({ digest: "d1", createdAt: "2030-01-01T00:00:00.000Z" }));
                    }
                    return s.exec(sql, params);
                  };
                }
                const v = Reflect.get(s, p, s);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const swept = await sweepExpiredProposals(racyData as DataLayer, at);
    assert(raced, "the racing re-stage should have fired");
    assertEquals(swept, 0);
    assert((await seqOf("d1")) > seq0, "the injected re-stage bumped stage_seq past the sweep's snapshot");
    const d1 = await deliveryGraphProposals(data).get("d1");
    assertEquals(d1?.status, "staged");
    assert(!isProposalExpired(d1?.expires_at ?? ""), "the fresh revision retains its future TTL — it was not expired by the stale sweep");
  });
});

test("markProposalDismissed: flipping a live `staged` row returns true and lands it `dismissed`", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    const flipped = await markProposalDismissed(data, "d1");
    // A real flip reports success (res.changed > 0) so the door can return 200/ok:true.
    assertEquals(flipped, true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dismissed");
  });
});

test("markProposalDismissed: only a `staged` row is flipped; an already-terminal (dispatched) row is left untouched", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    await markProposalDispatched(data, "d1");
    // A dismiss landing after the row already moved on must NOT clobber the terminal status, and must
    // report the lost race by returning `false` so the door can 400 instead of misreporting success.
    const flipped = await markProposalDismissed(data, "d1");
    assertEquals(flipped, false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("markProposalDismissed: a dispatch racing between the door's liveness read and the write is NOT clobbered to `dismissed`", async () => {
  await withData(async (data) => {
    // A live staged proposal — the door's `getStagedProposal` sees it as `staged` before the write.
    await stageProposal(data, row());

    // Wrap the data layer so that, in the window between the door's liveness read and `markProposalDismissed`'s
    // guarded `exec`, the operator dispatches the proposal (status: staged -> dispatched). A blind
    // update-by-key would clobber that dispatch back to `dismissed`; the guarded UPDATE (`WHERE status='staged'`)
    // must instead no-op and leave the row `dispatched`.
    let raced = false;
    const racyData = new Proxy(data, {
      get(target, prop, receiver) {
        if (prop === "open") {
          return () => {
            const src = target.open();
            return new Proxy(src, {
              get(s, p) {
                if (p === "exec") {
                  return async (sql: string, params?: unknown[]) => {
                    if (!raced) {
                      raced = true;
                      await markProposalDispatched(data, "d1");
                    }
                    return s.exec(sql, params);
                  };
                }
                const v = Reflect.get(s, p, s);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const flipped = await markProposalDismissed(racyData as DataLayer, "d1");
    assert(raced, "the racing dispatch should have fired");
    // The guarded UPDATE changed 0 rows (row was `dispatched` at write time) → returns false so the door 400s.
    assertEquals(flipped, false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("markProposalExpired: flipping a live `staged` row returns true and lands it `expired`", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    const flipped = await markProposalExpired(data, "d1");
    // A real flip reports success (res.changed > 0).
    assertEquals(flipped, true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "expired");
  });
});

test("markProposalExpired: only a `staged` row is flipped; an already-terminal (dispatched) row is left untouched", async () => {
  await withData(async (data) => {
    await stageProposal(data, row());
    await markProposalDispatched(data, "d1");
    // A retirement landing after the row already moved on must NOT clobber the terminal status back to
    // `expired`, and must report the lost race by returning `false`.
    const flipped = await markProposalExpired(data, "d1");
    assertEquals(flipped, false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dispatched");
  });
});

test("markProposalExpired: a dismiss racing between the dispatch door's liveness read and the write is NOT clobbered to `expired`", async () => {
  await withData(async (data) => {
    // A live staged proposal — the dispatch door's `getStagedProposal` sees it as `staged` before the write.
    await stageProposal(data, row());

    // Wrap the data layer so that, in the window between the door's liveness read and `markProposalExpired`'s
    // guarded `exec`, the operator dismisses the proposal (status: staged -> dismissed). A blind
    // update-by-key would clobber that dismiss back to `expired`; the guarded UPDATE (`WHERE status='staged'`)
    // must instead no-op and leave the row `dismissed`.
    let raced = false;
    const racyData = new Proxy(data, {
      get(target, prop, receiver) {
        if (prop === "open") {
          return () => {
            const src = target.open();
            return new Proxy(src, {
              get(s, p) {
                if (p === "exec") {
                  return async (sql: string, params?: unknown[]) => {
                    if (!raced) {
                      raced = true;
                      await markProposalDismissed(data, "d1");
                    }
                    return s.exec(sql, params);
                  };
                }
                const v = Reflect.get(s, p, s);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const flipped = await markProposalExpired(racyData as DataLayer, "d1");
    assert(raced, "the racing dismiss should have fired");
    // The guarded UPDATE changed 0 rows (row was `dismissed` at write time) → returns false.
    assertEquals(flipped, false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "dismissed");
  });
});

test("markProposalExpired: an `expectedStageSeq` guard NO-OPs when a concurrent re-stage bumped the revision (corrupt-graph retirement does not retire a newer graph)", async () => {
  await withData(async (data) => {
    const seqOf = async (digest: string): Promise<number> => {
      const rows = await data.open().query<{ stage_seq: number }>(`SELECT "stage_seq" FROM "delivery_graph_proposals" WHERE "digest" = ?`, [digest]);
      return rows.length ? Number(rows[0].stage_seq) : -1;
    };
    // The dispatch door reads a `staged` proposal at revision `seq0` (its graph is corrupt).
    await stageProposal(data, row());
    const seq0 = await seqOf("d1");
    // Before the corrupt-graph retirement fires, a concurrent re-stage overwrites the SAME digest with a
    // fresh (valid) graph, bumping `stage_seq`.
    await stageProposal(data, row());
    const seq1 = await seqOf("d1");
    assert(seq1 > seq0, "the re-stage bumped stage_seq");
    // The retirement guarded on the STALE revision must no-op (return false) and leave the newer graph staged.
    const flipped = await markProposalExpired(data, "d1", seq0);
    assertEquals(flipped, false);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "staged");
    // Guarded on the CURRENT revision, it retires as usual.
    assertEquals(await markProposalExpired(data, "d1", seq1), true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "expired");
  });
});
test("markProposalUndispatched: a failed launch restores the claimed approval to `staged` when no newer revision exists (#1111)", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1" }));
    const seq = (await getStagedProposal(data, "d1"))?.stage_seq ?? 0;
    assertEquals(await markProposalDispatched(data, "d1", seq), true);
    assertEquals(await markProposalUndispatched(data, "d1", seq), true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "staged");
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.stage_seq, seq);
  });
});

test("markProposalUndispatched: a newer same-logical-key revision staged while the approval was held `dispatched` makes the return land `superseded` — never two dispatchable revisions (#1111 review)", async () => {
  await withData(async (data) => {
    await stageProposal(data, row({ digest: "d1" }));
    const seq = (await getStagedProposal(data, "d1"))?.stage_seq ?? 0;
    // Fence acquired: the approval is claimed `dispatched`.
    assertEquals(await markProposalDispatched(data, "d1", seq), true);
    // A replacement revision of the same logical graph is staged mid-launch.
    await stageProposal(data, row({ digest: "d2" }));
    // The launch fails; the fence releases the claim.
    assertEquals(await markProposalUndispatched(data, "d1", seq), true);
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.status, "superseded");
    assertEquals((await deliveryGraphProposals(data).get("d1"))?.stage_seq, seq);
    assertEquals((await deliveryGraphProposals(data).get("d2"))?.status, "staged");
    const live = (await listStagedProposals(data)).filter((r) => r.logical_key === "runbook").map((r) => r.digest);
    assertEquals(live, ["d2"]);
  });
});
