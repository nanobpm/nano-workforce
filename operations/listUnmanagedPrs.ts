// GET /app/api/unmanaged-prs → operationId `listUnmanagedPrs` (issue #1223).
// Open PRs in the watched repos (NANO_WORKFORCE_WATCHED_REPOS) with NO convergence loop here —
// `orphaned` (nwf-authored / once tracked, loop lost e.g. by an instance move), `bot`, `external` —
// with age, CI and mergeable state, plus each repo's latest scan outcome (a failed read is reported,
// never a silent zero). Served from `unmanaged_prs`, which the poller's hourly orphan scan
// (app/unmanagedPrs.ts) maintains; `?refresh=true` forces a DISCOVERY-ONLY scan first (still one call per repo; a GET never auto-adopts —
// adoption with merge intent is the POST `adoptPr` / the poller's own pass).

import { watchedRepos } from "../app/intermittentTests.ts";
import { pollUnmanagedPrs } from "../app/unmanagedPrPass.ts";
import { listUnmanagedRows, scanStatuses, untrackedClass } from "../app/unmanagedPrs.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listUnmanagedPrs", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listUnmanagedPrs rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (query.refresh === true) await pollUnmanagedPrs(app.data, app.engine, { force: true, autoAdopt: false });
  const items = (await listUnmanagedRows(app.data.open())).map((r) => ({
    prKey: r.pr_key,
    repo: r.repo,
    number: r.number,
    title: r.title,
    url: r.url,
    author: r.author,
    classification: untrackedClass(r.classification),
    headRef: r.head_ref,
    draft: r.draft === 1,
    ciState: r.ci_state,
    mergeable: r.mergeable,
    createdAt: r.pr_created_at,
    ageDays: r.age_days,
    scannedAt: r.scanned_at,
  }));
  return { status: 200, body: { items, page: { totalItems: items.length }, repos: scanStatuses(watchedRepos()) } };
});
