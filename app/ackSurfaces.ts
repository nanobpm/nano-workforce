// The ONE registry of dismissable (acknowledgeable) surfaces (issue #1151). Each per-row acknowledge
// op (`acknowledgePr` / `acknowledgeEpic` / `acknowledgeDone` / `acknowledgeDeliveryGraph`) AND the
// Overview's bulk "Dismiss selected" op (`acknowledgeBulk`) read their {@link AckSurface} from here, so
// the bulk path is a pure iteration over the SAME canonical `acknowledgeVia` per-row path — there is no
// parallel dismiss implementation to drift.

import type { AckSurface } from "./acknowledge.ts";
import { deliveryGraphReadModel } from "./deliveryGraphReadModel.ts";
import { featureReadModel } from "./featureReadModel.ts";
import { planReadModel } from "./planReadModel.ts";
import { pullRequestReadModel } from "./pullRequestReadModel.ts";

/** The dismissable kinds, as named on the bulk op's `kind` field. */
export const ACK_KINDS = ["pr", "epic", "feature", "deliveryGraph"] as const;
export type AckKind = (typeof ACK_KINDS)[number];

export const ACK_SURFACES: Readonly<Record<AckKind, AckSurface>> = Object.freeze({
  pr: {
    view: pullRequestReadModel.decl.name,
    baseTable: "pull_requests",
    keyColumn: "pr_key",
    label: "pull request",
    notDismissableError: "pull request is not terminal",
  },
  epic: {
    view: planReadModel.decl.name,
    baseTable: "plans",
    keyColumn: "plan_key",
    label: "epic",
    notDismissableError: "epic is not resolved",
  },
  feature: {
    view: featureReadModel.decl.name,
    baseTable: "feature_runs",
    keyColumn: "feature_key",
    label: "feature run",
    notDismissableError: "feature run is not terminal",
  },
  deliveryGraph: {
    view: deliveryGraphReadModel.decl.name,
    baseTable: "delivery_graph_runs",
    keyColumn: "run_key",
    label: "delivery-graph run",
    notDismissableError: "delivery-graph run is not terminal",
  },
});

export function isAckKind(v: unknown): v is AckKind {
  return typeof v === "string" && ACK_KINDS.some((k) => k === v);
}
