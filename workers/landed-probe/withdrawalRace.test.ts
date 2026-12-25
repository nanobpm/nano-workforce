// Issue #1932: end-to-end race coverage for the app's own dependency withdrawal vs the landed probe's
// manual-dequeue classification. The unit tests (app/classifyMergeGroupEviction.test.ts,
// workers/landed-probe/worker.test.ts) mock the ledger; here the poller's canonical withdrawal section
// (`evictAndRecordUnderLock` + `recordDequeued`, as the queued pass runs it) and the landed-probe
// worker's full composition (`runLandedProbe`) run concurrently against ONE booted app's real `merges`
// table. Only GitHub is faked: the app's own dequeue shows up on the removal timeline as a MANUAL
// removal by the operator account it runs under — exactly what must never be recorded as a person's.
// A deterministic sweep of interleavings (each await point delayed by 0..n event-loop turns) replaces
// any timing luck, so the test can never flake.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { assert, assertEquals } from "#test-assert";
import type { PrState } from "../../app/github.ts";
import { DEPENDENCY_WITHDRAWAL_PREFIX, queueObservationGeneration, recordDequeued } from "../../app/mergeAudit.ts";
import { evictAndRecordUnderLock, MERGE_GROUP_FAILED_OUTCOME } from "../../app/mergeGroupSkew.ts";
import type { QueueRemovalEvent } from "../../app/mergeQueueRemoval.ts";
import { NO_ENTRY_EVICTED_OUTCOME } from "../../app/mergeStage.ts";
import { runLandedProbe } from "./worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "../..");
const REPO = "acme/app";
const HEAD = "d".repeat(40);
const DELAYS = [0, 1, 3] as const;

type App = Awaited<ReturnType<typeof bootPreMigrated>>;
type Data = Parameters<typeof runLandedProbe>[0];
let app: App;
let dir: string;
let nextPr = 100;

before(async () => {
  dir = testTmpDir("nwf-withdrawal-race-");
  app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
});
after(async () => {
  await app.stop();
  rmSync(dir, { recursive: true, force: true });
});

const data = (): Data => app.db as unknown as Data;
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

const state = (inQueue: boolean): PrState =>
  ({
    merged: false,
    state: "open",
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: HEAD,
    mergeQueueEntry: inQueue,
    unresolvedThreads: -1,
  }) as unknown as PrState;

/** One PR with a live queue entry: a fresh key on the shared ledger, plus its fake GitHub side. */
async function enqueuedPr() {
  const number = nextPr++;
  const prKey = `${REPO}#${number}`;
  const t = new Date().toISOString();
  await data().table("pull_requests", "pr_key").insert({ pr_key: prKey, repo: REPO, number, url: `https://github.com/${REPO}/pull/${number}`, status: "waiting_merge", merge_requested: 1, created_at: t, updated_at: t });
  await data().table("merges", "id").insert({ pr_key: prKey, outcome: "queued", method: "queue", detail: "enqueued", at: new Date(Date.now() - 60_000).toISOString() });
  const gh = { inQueue: true, events: [] as QueueRemovalEvent[] };
  const dequeue = () => {
    gh.inQueue = false;
    gh.events.push({ reason: "MANUAL", actorLogin: "operator", actorType: "User", createdAt: new Date().toISOString() } as QueueRemovalEvent);
  };
  return { number, prKey, gh, dequeue };
}

function probe(pr: Awaited<ReturnType<typeof enqueuedPr>>, timelineTurns: number, effects: string[]) {
  return runLandedProbe(data(), { repo: REPO, prNumber: pr.number, prKey: pr.prKey, landedExtensions: 0, jobKey: `job-${pr.number}` }, "", {
    fetch: async () => state(pr.gh.inQueue),
    readComments: async () => [],
    readRemovals: async () => {
      const seen = [...pr.gh.events];
      await turns(timelineTurns);
      return seen;
    },
    applyEffects: async (_r, _n, _t, _st, skew) => {
      effects.push(JSON.stringify(skew));
      return { reason: "manual", dequeuedAs: "manual" };
    },
  });
}

async function rows(prKey: string) {
  return (await data().table("merges", "id").find({ pr_key: prKey })) as { outcome: string; detail: string }[];
}
const manualRows = (rs: { outcome: string; detail: string }[]) => rs.filter((r) => r.outcome === MERGE_GROUP_FAILED_OUTCOME && /"decision":"manual"/.test(r.detail));

test("an app-initiated dependency withdrawal racing the landed probe is never recorded as a manual removal (issue #1932)", async () => {
  let sawAbsence = 0;
  for (const inFlight of DELAYS) {
    for (const auditDelay of DELAYS) {
      for (const probeStart of DELAYS) {
        for (const timeline of DELAYS) {
          const cell = `inFlight=${inFlight} auditDelay=${auditDelay} probeStart=${probeStart} timeline=${timeline}`;
          const pr = await enqueuedPr();
          const generation = queueObservationGeneration(await rows(pr.prKey));
          // The poller's queued pass, dependency still open: dequeue + audit as ONE locked section.
          const poller = evictAndRecordUnderLock(
            pr.prKey,
            async () => {
              pr.dequeue(); // GitHub applied it; the response is still in flight for `inFlight` turns
              await turns(inFlight);
              return { kind: "removed", detail: "dequeued" };
            },
            async (ev) => {
              await turns(auditDelay);
              await recordDequeued(data(), pr.prKey, `${DEPENDENCY_WITHDRAWAL_PREFIX}${REPO}#1 open (${ev.detail})`, new Date().toISOString(), generation);
            },
          );
          const effects: string[] = [];
          const probing = (async () => {
            await turns(probeStart);
            return probe(pr, timeline, effects);
          })();
          const [, out] = await Promise.all([poller, probing]);
          const ledger = await rows(pr.prKey);
          assertEquals(manualRows(ledger).length, 0, `no manual removal recorded (${cell})`);
          assertEquals(ledger.filter((r) => r.outcome === NO_ENTRY_EVICTED_OUTCOME).length, 0, `no recovery budget charged (${cell})`);
          assertEquals(effects, [], `no eviction effects applied (${cell})`);
          assertEquals(out.mergeStatus, undefined, `no dequeued:<reason> status (${cell})`);
          if (out.landedVerdict === "evicted") sawAbsence++;
          else assertEquals(out.landedVerdict, "waiting", `a pre-dequeue read falls through to the comment check (${cell})`);
        }
      }
    }
  }
  // The sweep must actually exercise the race: the probe saw the absence in many cells.
  assert(sawAbsence > 0, `the probe observed the dequeue in at least one interleaving (got ${sawAbsence})`);
});

test("control: a person's dequeue with no app withdrawal IS recorded as manual by the same harness (issue #1932)", async () => {
  const pr = await enqueuedPr();
  pr.dequeue();
  const effects: string[] = [];
  const out = await probe(pr, 0, effects);
  assertEquals(manualRows(await rows(pr.prKey)).length, 1);
  assertEquals(effects.length, 1);
  assertEquals(out.mergeStatus, "dequeued:manual");
});
