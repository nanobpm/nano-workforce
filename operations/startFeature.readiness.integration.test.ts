// Integration coverage for the intake READINESS gate (issue #295) driven through the operation EDGE —
// `startFeature` → `parseFeatureReadiness` → the started run's variables. The unit tests in
// app/featureReadiness.test.ts already prove the parser derives `probes`/`probeTimeout`/`probePollEvery`
// correctly in isolation, and app/feature.test.ts proves `startFeature` seeds them onto the run. What
// nothing asserted — and what regressed in issue #579 — is that the OPERATION threads the parser's
// output through to `startFeature` intact: a too-narrow local dropped `probePollEvery` on the floor, so
// every gated start (`blockedOn`/`readiness`) 500'd on startFeature's invariant. This file locks the
// composed door behaviour: a gated start returns 202 and the run it fans out carries non-blank bounds.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { resetDefaultBranchCache } from "../app/github.ts";
import { noopLog } from "../test/log.ts";
import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { issueStateCommand } from "../app/featureReadiness.ts";
import startFeature from "./startFeature.ts";

// ── in-memory github model (default branch = main, so `confirmDefaultBase` is required) ───────────
function githubFetch(repo: string) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === `/repos/${repo}`) return Promise.resolve(json({ default_branch: "main" }));
    const refPrefix = `/repos/${repo}/git/ref/heads/`;
    if (method === "GET" && path.startsWith(refPrefix)) {
      const branch = decodeURIComponent(path.slice(refPrefix.length));
      if (branch !== "main" && branch !== "epic/integration") return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(json({ ref: `refs/heads/${branch}`, object: { sha: `${branch}-sha` } }));
    }
    return Promise.resolve(new Response(`unexpected ${method} ${path}`, { status: 500 }));
  };
}

async function withGithub<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "tok";
  resetDefaultBranchCache();
  globalThis.fetch = githubFetch(repo) as typeof fetch;
  try {
    return await fn();
  } finally {
    resetDefaultBranchCache();
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  }
}

// ── in-memory app (data + engine) ────────────────────────────────────────────
// `started` records each engine.createInstance call so a test can assert the run's seeded variables.
function makeApp() {
  const tables = new Map<string, Record<string, unknown>[]>();
  const started: { processDefinitionId?: string; variables?: Record<string, unknown> }[] = [];
  const table = (name: string, key: string) => {
    const rows = tables.get(name) ?? (() => {
      const fresh: Record<string, unknown>[] = [];
      tables.set(name, fresh);
      return fresh;
    })();
    return {
      get: (k: unknown) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
      find: (q: Record<string, unknown>) =>
        Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
      findOne: (q: Record<string, unknown>) =>
        Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null),
      insert: (r: Record<string, unknown>) => {
        rows.push(r);
        return Promise.resolve(r);
      },
      update: (k: unknown, patch: Record<string, unknown>) => {
        const row = rows.find((r) => r[key] === k);
        if (row) Object.assign(row, patch);
        return Promise.resolve(row);
      },
      delete: (k: unknown) => {
        const i = rows.findIndex((r) => r[key] === k);
        if (i >= 0) rows.splice(i, 1);
        return Promise.resolve();
      },
    };
  };
  const app = {
    // `open()` is the raw-SQL seam: repo-lock admission is a no-op here, but the guarded live
    // autoResolveEscalations adoption (issue #1357) is modelled so it reports the affected-row count.
    data: {
      table: withTrackingViews(table),
      open: () => ({
        exec: async (sql: string, params: unknown[] = []) => {
          // Both statements of the guarded adoption (app/feature.ts adoptAutoResolveOnLiveFeatureRun):
          // the incarnation-guarded provenance upsert, then the flag CAS (incarnation + flag<>1, plus
          // the default-source guard on the derived path). Any other SQL here is a stale mock.
          if (/^INSERT INTO "auto_resolve_escalations_sources"/.test(sql)) {
            const [subject_key, source, updated_at, feature_key, process_key] = params;
            if (!(tables.get("feature_runs") ?? []).some((r) => r.feature_key === feature_key && r.process_key === process_key)) {
              return { changed: 0 };
            }
            const rows = tables.get("auto_resolve_escalations_sources") ?? [];
            tables.set("auto_resolve_escalations_sources", rows);
            const hit = rows.find((r) => r.subject_key === subject_key);
            if (hit) Object.assign(hit, { source, updated_at });
            else rows.push({ subject_key, source, updated_at });
            return { changed: 1 };
          }
          if (/^UPDATE "feature_runs" SET "auto_resolve_escalations" = 1, "updated_at" = \? WHERE "feature_key" = \? AND "process_key" = \? AND "auto_resolve_escalations" <> 1/.test(sql)) {
            const [updated_at, feature_key, process_key, subject] = params;
            if (/"source" = 'default'/.test(sql)) {
              const src = (tables.get("auto_resolve_escalations_sources") ?? []).find((r) => r.subject_key === subject);
              if (src?.source !== "default") return { changed: 0 };
            }
            let changed = 0;
            for (const r of tables.get("feature_runs") ?? []) {
              if (r.feature_key === feature_key && r.process_key === process_key && r.auto_resolve_escalations !== 1) {
                r.auto_resolve_escalations = 1;
                r.updated_at = updated_at;
                changed += 1;
              }
            }
            return { changed };
          }
          return { changed: 0 };
        },
        query: async () => [],
      }),
      source: policySqlite().source,
    },
    engine: {
      createInstance: (req: { processDefinitionId?: string; variables?: Record<string, unknown> }) => {
        started.push(req);
        return Promise.resolve({ processInstanceKey: "PI-F1" });
      },
    },
    log: noopLog(),
  } as any as AppApi;
  return { app, started, tables };
}

function input(body: unknown) {
  return {
    req: { method: "POST", path: "/", query: new URLSearchParams(), headers: new Headers(), text: async () => "" } as any,
    params: {},
    query: {},
    body,
  };
}

const REPO = "owner/repo";
const GATED_BASE = { baseBranch: "main", confirmDefaultBase: true } as const;

// ── the #579 regression: a gated start must reach 202 AND thread the bounds through ───────────────

test("blockedOn gate → 202 and the started run carries non-blank probeTimeout + probePollEvery", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({ issue: `${REPO}#577`, ...GATED_BASE, blockedOn: [`${REPO}#578`] }),
      app,
    )) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    const v = started[0].variables as Record<string, unknown>;
    // The regressed field: it was dropped by a too-narrow local, so the run seeded a blank cadence and
    // startFeature's invariant threw → 500. Both bounds must arrive non-blank.
    assertEquals((v.probeTimeout as string).trim().length > 0, true);
    assertEquals((v.probePollEvery as string).trim().length > 0, true);
    assertEquals(Array.isArray(v.readinessProbes) && (v.readinessProbes as unknown[]).length === 1, true);
  });
});

test("explicit readiness descriptor list → 202 with both bounds threaded to the run", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({
        issue: `${REPO}#577`,
        ...GATED_BASE,
        readiness: [{ kind: "command", target: issueStateCommand("owner/repo", 578), match: { stdoutIncludes: "closed" } }],
      }),
      app,
    )) as any;
    assertEquals(res.status, 202);
    const v = started[0].variables as Record<string, unknown>;
    assertEquals((v.probeTimeout as string).trim().length > 0, true);
    assertEquals((v.probePollEvery as string).trim().length > 0, true);
  });
});

test("blockedOn + consumerPackage (capability edge) → 202 with both bounds threaded", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({ issue: `${REPO}#577`, ...GATED_BASE, blockedOn: [`${REPO}#578`], consumerPackage: "@nanobpm/engine-wasm" }),
      app,
    )) as any;
    assertEquals(res.status, 202);
    const v = started[0].variables as Record<string, unknown>;
    assertEquals((v.probeTimeout as string).trim().length > 0, true);
    assertEquals((v.probePollEvery as string).trim().length > 0, true);
    const probes = v.readinessProbes as { kind?: string }[];
    assertEquals(probes[0]?.kind, "capability");
  });
});

// ── regression: an UNGATED start still passes null/absent for both bounds (gate skipped) ──────────

test("no readiness ⇒ 202 and the run seeds null probeTimeout + probePollEvery (gate skipped)", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE }), app)) as any;
    assertEquals(res.status, 202);
    const v = started[0].variables as Record<string, unknown>;
    assertEquals(v.probeTimeout, null);
    assertEquals(v.probePollEvery, null);
    assertEquals(v.readinessProbes, null);
  });
});

// ── a malformed gate is a caller-meaningful 400, never a 500 ──────────────────────────────────────

test("malformed readiness descriptor → 400 at the edge (never a 500)", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({ issue: `${REPO}#577`, ...GATED_BASE, blockedOn: [""] }),
      app,
    )) as any;
    assertEquals(res.status, 400);
    assertEquals(typeof res.body.error, "string");
    assertEquals(started.length, 0);
  });
});

// ── issue #1375: start-feature sets the readiness probe timeout ────────────────────────────────

test("probeTimeout P2D → every compiled probe carries it, the run is bounded by it, and it is echoed", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({
        issue: `${REPO}#577`,
        ...GATED_BASE,
        probeTimeout: "P2D",
        blockedOn: [`${REPO}#578`, `${REPO}#579`],
        readiness: [{ kind: "http", target: "https://example.com/health" }],
      }),
      app,
    )) as any;
    assertEquals(res.status, 202);
    const v = started[0].variables as Record<string, unknown>;
    assertEquals(v.probeTimeout, "P2D");
    const probes = v.readinessProbes as { poll?: { timeoutMs?: number } }[];
    assertEquals(probes.length, 3);
    for (const p of probes) assertEquals(p.poll?.timeoutMs, 2 * 86_400_000);
    assertEquals(res.body.effective.readiness, { timeout: "P2D", pollEvery: v.probePollEvery });
  });
});

test("blockedOn without probeTimeout → the long issue/PR default (P3D), not 30 minutes", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE, blockedOn: [`${REPO}#578`] }), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started[0].variables?.probeTimeout, "P3D");
    assertEquals(res.body.effective.readiness.timeout, "P3D");
  });
});

test("invalid probeTimeout → 400 with a field error, nothing started", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({ issue: `${REPO}#577`, ...GATED_BASE, probeTimeout: "two days", blockedOn: [`${REPO}#578`] }),
      app,
    )) as any;
    assertEquals(res.status, 400);
    assertEquals(res.body.field, "probeTimeout");
    assertEquals((res.body.error as string).includes("probeTimeout"), true);
    assertEquals(started.length, 0);
  });
});

// ── human approval before merge (issue #826): threaded through the edge; issue #1041: an explicit
// `autoMerge: false` alongside `humanApproval: true` is a contradiction → 400, never a silent drop ─

test("humanApproval reaches the run with autoMerge; contradicting autoMerge:false is a 400", async () => {
  await withGithub(REPO, async () => {
    {
      const { app, started } = makeApp();
      const body = { issue: `${REPO}#577`, ...GATED_BASE, converge: true, autoMerge: true, humanApproval: true };
      const res = (await startFeature(input(body), app)) as any;
      assertEquals(res.status, 202);
      assertEquals(started[0].variables?.humanApproval, true);
    }
    {
      const { app, started } = makeApp();
      const body = { issue: `${REPO}#577`, ...GATED_BASE, converge: true, autoMerge: false, humanApproval: true };
      const res = (await startFeature(input(body), app)) as any;
      assertEquals(res.status, 400);
      assertEquals(started.length, 0);
    }
  });
});

// ── issue #1041: the door never silently drops a flag the caller set true; effective flags echoed ─

test("start/feature flag table: true implies prerequisites, contradictions 400, effective flags echoed", async () => {
  const vals = [undefined, false, true] as const;
  await withGithub(REPO, async () => {
    for (const converge of vals) {
      for (const autoMerge of vals) {
        for (const humanApproval of vals) {
          const { app, started } = makeApp();
          const flags: Record<string, boolean> = {};
          if (converge !== undefined) flags.converge = converge;
          if (autoMerge !== undefined) flags.autoMerge = autoMerge;
          if (humanApproval !== undefined) flags.humanApproval = humanApproval;
          const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE, ...flags }), app)) as any;
          const label = JSON.stringify(flags);
          const contradictory =
            (humanApproval === true && autoMerge === false) ||
            ((autoMerge === true || humanApproval === true) && converge === false);
          if (contradictory) {
            assertEquals(res.status, 400, label);
            assertEquals(started.length, 0, label);
            continue;
          }
          assertEquals(res.status, 202, label);
          const v = started[0].variables as Record<string, unknown>;
          for (const k of ["converge", "autoMerge", "humanApproval"] as const) {
            assertEquals(res.body[k], v[k], `${label}: echoed ${k} matches the run`);
            if (flags[k] === true) assertEquals(v[k], true, `${label}: ${k} silently dropped`);
          }
        }
      }
    }
  });
});

// ── issue #916: a present-but-non-boolean `autoMerge` is a 400 at the door, never a silent false ──

test("non-boolean autoMerge → 400 at the edge (never silently review-only)", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(
      input({ issue: `${REPO}#577`, ...GATED_BASE, converge: true, autoMerge: "true" }),
      app,
    )) as any;
    assertEquals(res.status, 400);
    assertEquals(typeof res.body.error, "string");
    assertEquals(started.length, 0, "a rejected door never starts a run");
  });
});

for (const flag of ["converge", "autoMerge", "humanApproval"] as const) {
  for (const bad of [null, undefined]) {
    test(`explicitly present ${flag}: ${String(bad)} → 400 (non-nullable schema, never read as omitted)`, async () => {
      await withGithub(REPO, async () => {
        const { app, started } = makeApp();
        const res = (await startFeature(
          input({ issue: `${REPO}#578`, ...GATED_BASE, converge: true, [flag]: bad }),
          app,
        )) as any;
        assertEquals(res.status, 400);
        assertEquals(started.length, 0, "a rejected door never starts a run");
      });
    });
  }
}

// ── issue #989: an omitted baseBranch resolves to the repository default branch in ONE call ───────

test("omitted baseBranch → 202 on the default branch with no confirm round trip, resolved base echoed", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#989` }), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(res.body.baseBranch, "main");
    assertEquals(started.length, 1);
    assertEquals((started[0].variables as Record<string, unknown>).baseBranch, "main");
  });
});

test("explicitly naming the default branch still needs confirmDefaultBase — accepted in the first call", async () => {
  await withGithub(REPO, async () => {
    const { app } = makeApp();
    const refused = (await startFeature(input({ issue: `${REPO}#989`, baseBranch: "main" }), app)) as any;
    assertEquals(refused.status, 400);
    const ok = (await startFeature(input({ issue: `${REPO}#990`, ...GATED_BASE }), app)) as any;
    assertEquals(ok.status, 202);
    assertEquals(ok.body.baseBranch, "main");
  });
});

test("already-active echoes the LIVE run's persisted base, not the re-request's resolved default", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const first = (await startFeature(input({ issue: `${REPO}#991`, baseBranch: "epic/integration" }), app)) as any;
    assertEquals(first.status, 202);
    assertEquals(first.body.baseBranch, "epic/integration");
    const again = (await startFeature(input({ issue: `${REPO}#991` }), app)) as any;
    assertEquals(again.status, 202);
    assertEquals(again.body.outcome, "already-active");
    assertEquals(again.body.baseBranch, "epic/integration");
    assertEquals(started.length, 1);
  });
});

test("already-active omits the effective flags: the re-request's flags were not applied (issue #1041)", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const first = (await startFeature(input({ issue: `${REPO}#992`, ...GATED_BASE, converge: true }), app)) as any;
    assertEquals(first.status, 202);
    assertEquals(first.body.autoMerge, false);
    const again = (await startFeature(input({ issue: `${REPO}#992`, ...GATED_BASE, autoMerge: true }), app)) as any;
    assertEquals(again.status, 202);
    assertEquals(again.body.outcome, "already-active");
    for (const k of ["converge", "autoMerge", "humanApproval"]) assertEquals(k in again.body, false, k);
    assertEquals(started.length, 1);
  });
});

// Issue #1357 review: an explicit autoResolveEscalations opt-in IS adopted onto a live run, so the
// response must report it and must not claim every setting was "NOT applied".
test("already-active reports an adopted autoResolveEscalations opt-in instead of 'NOT applied' (issue #1357)", async () => {
  await withGithub(REPO, async () => {
    const { app, started, tables } = makeApp();
    const first = (await startFeature(input({ issue: `${REPO}#993`, ...GATED_BASE, autoResolveEscalations: false }), app)) as any;
    assertEquals(first.status, 202);
    const plain = (await startFeature(input({ issue: `${REPO}#993`, ...GATED_BASE }), app)) as any;
    assertEquals(plain.body.outcome, "already-active");
    assertEquals("autoResolveEscalations" in plain.body, false);
    assertEquals(plain.body.warnings[0].includes("NOT applied; the live run keeps its own"), true);
    const optIn = (await startFeature(input({ issue: `${REPO}#993`, ...GATED_BASE, autoResolveEscalations: true }), app)) as any;
    assertEquals(optIn.status, 202);
    assertEquals(optIn.body.outcome, "already-active");
    assertEquals(optIn.body.autoResolveEscalations, true);
    assertEquals(optIn.body.warnings.length, 1);
    assertEquals(optIn.body.warnings[0].includes("autoResolveEscalations=true was adopted"), true);
    // The adoption must PERSIST, not merely be reported: the stored flag widens to 1 with explicit provenance.
    const runs = tables.get("feature_runs") ?? [];
    assertEquals(runs.length, 1);
    assertEquals(runs[0]?.auto_resolve_escalations, 1);
    const src = (tables.get("auto_resolve_escalations_sources") ?? []).find((r) => r.subject_key === `feature:${String(runs[0]?.feature_key)}`);
    assertEquals(src?.source, "explicit");
    assertEquals(started.length, 1);
  });
});

// ── adversarial-review regression: a THROWING default-branch lookup is the missing-base 400 ─────
// When `baseBranch` is omitted the operation resolves the repo default branch itself — but
// `fetchDefaultBranch` THROWS on any GitHub error (a non-ok fetch for an unknown/private repo, a
// GitHub outage, or a gh/JSON.parse failure on the gh path). The lookup ran OUTSIDE the admitPlan
// try/catch, so that throw escaped the delegate as an unhandled 500 instead of falling into the
// existing "default branch could not be resolved" 400. The lookup must catch → null (+ warn), so
// admitPlan's MissingBaseBranchError path produces the 400. Both GitHub-failure variants (an HTTP
// error status and a network-level reject) must degrade the same way — never a 500, never a run.

async function withGithubFailure<T>(statusOrReject: number | "reject", fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "tok";
  resetDefaultBranchCache();
  globalThis.fetch = (() =>
    statusOrReject === "reject"
      ? Promise.reject(new Error("network unreachable"))
      : Promise.resolve(new Response("Not Found", { status: statusOrReject }))) as typeof fetch;
  try {
    return await fn();
  } finally {
    resetDefaultBranchCache();
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  }
}

for (const [label, failure] of [
  ["an HTTP error status (unknown/private repo)", 404],
  ["a network-level reject (GitHub outage)", "reject"],
] as const) {
  test(`omitted baseBranch + default-branch lookup fails with ${label} → 400, never a 500 or a started run`, async () => {
    await withGithubFailure(failure, async () => {
      const { app, started } = makeApp();
      const res = (await startFeature(input({ issue: `${REPO}#989` }), app)) as any;
      assertEquals(res.status, 400);
      assertEquals(typeof res.body.error, "string");
      assertEquals(
        (res.body.error as string).includes("default branch could not be resolved"),
        true,
        `expected the missing-base 400 message, got: ${res.body.error}`,
      );
      assertEquals(started.length, 0, "a rejected door never starts a run");
    });
  });
}
