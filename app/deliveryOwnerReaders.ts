// The ONE set of tracking-view readers `isLiveDeliveryOwner` consults (issues #1254, #1511), and its
// case-insensitive wrapper. Shared by the unowned-skip pass and the escalation inbox's gate-target notes.
import type { DataLayer } from "@nanobpm/urban";
import { derivePlanDelivery, FEATURE_ACTIVE_STATUSES, PLAN_ACTIVE_STATUSES, PR_ACTIVE_STATUSES } from "./deliveryPasses.ts";
import { featureRunsTracking } from "./feature.ts";
import type { DeliveryOwnerReaders } from "./issueOwnership.ts";
import { plansTracking } from "./plan.ts";
import { prsTracking } from "./prSubmit.ts";

/** Wrap {@link deliveryOwnerReaders} so the plan/run lookups match their stored key case-insensitively
 *  (GitHub owner/repo names are case-insensitive, issue #1511). `plans`/`feature_runs` keys are
 *  BINARY, so several case variants can coexist (an ended `Owner/Repo#7` beside a live
 *  `owner/repo#7`): EVERY variant is read and the most-live one wins, so an ended incarnation can
 *  never hide a live owner. With no stored variant the handle is read as given. */
export function caseInsensitiveOwnerReaders(data: DataLayer, base: DeliveryOwnerReaders): DeliveryOwnerReaders {
  const variants = async (table: "plans" | "feature_runs", col: "plan_key" | "feature_key", k: string): Promise<string[]> => {
    const sql = `SELECT ${col} FROM ${table} WHERE ${col} = ? COLLATE NOCASE ORDER BY ${col} = ? DESC`;
    // A data layer without a query surface (a minimal test seam) reads the handle as given.
    const rows = typeof data.open === "function" ? await data.open().query<Record<string, string>>(sql, [k, k]) : typeof data.source === "function" ? data.source().db.all<Record<string, string>>(sql, [k, k]) : [];
    const keys = rows.map((r) => r[col]).filter((v): v is string => typeof v === "string");
    return keys.length > 0 ? keys : [k];
  };
  const keyed = (row: { process_key?: string | null }): boolean => typeof row.process_key === "string" && row.process_key !== "";
  /** Read every variant; return the highest-ranked row (ties keep the exact-match-first order). */
  const best = async <T>(keys: string[], read: (k: string) => Promise<T | null | undefined>, rank: (row: T) => number | Promise<number>): Promise<T | null | undefined> => {
    let pick: T | null | undefined;
    let pickRank = -1;
    for (const k of keys) {
      const row = await read(k);
      if (!row) continue;
      const r = await rank(row);
      if (r > pickRank) {
        pick = row;
        pickRank = r;
      }
    }
    return pick;
  };
  return {
    ...base,
    plan: async (k) =>
      best(await variants("plans", "plan_key", k), base.plan, (p) =>
        p.delivery === "converging" || (base.planActive.includes(p.derived_status) && keyed(p)) ? 1 : 0,
      ),
    run: async (k) =>
      best(await variants("feature_runs", "feature_key", k), base.run, async (r) => {
        if (base.runActive.includes(r.derived_status) && keyed(r)) return 4;
        if (r.derived_status !== "converging") return 0;
        // A converging run is only as live as its PR: confirmed-live (active + keyed PR) ranks highest,
        // then UNKNOWN (no pr_key / unreadable PR row), then confirmed-dead — so a known-terminal
        // exact-case variant never hides a sibling whose ownership is unknown.
        const pr = r.pr_key ? await base.pr(r.pr_key) : null;
        if (!pr) return 2;
        return base.prActive.includes(pr.derived_status) && keyed(pr) ? 3 : 1;
      }),
  };
}

/** The ONE set of tracking-view readers {@link isLiveDeliveryOwner} consults (issues #1254, #1511). */
export function deliveryOwnerReaders(data: DataLayer): DeliveryOwnerReaders {
  return {
    plan: async (k) => {
      const p = await plansTracking(data).get(k);
      return p ? { ...p, delivery: await derivePlanDelivery(data, p) } : p;
    },
    run: (k) => featureRunsTracking(data).get(k),
    pr: (k) => prsTracking(data).get(k),
    planActive: PLAN_ACTIVE_STATUSES,
    runActive: FEATURE_ACTIVE_STATUSES,
    prActive: PR_ACTIVE_STATUSES,
  };
}
