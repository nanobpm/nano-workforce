// The poller-pass modules split out of app/service.ts (issue #1473), app-relative. ONE list so the
// source-scanning class guards (which used to read the single app/service.ts monolith) cover every
// module that now carries that code, and the service-size guard knows the sanctioned split.
export const SERVICE_PASS_MODULES = [
  "service.ts",
  "serviceConfig.ts",
  "prSubmit.ts",
  "overlapOrdering.ts",
  "prProjection.ts",
  "reviewStage.ts",
  "prTermination.ts",
  "mergeStage.ts",
  "activationPasses.ts",
  "gatePasses.ts",
  "missingPr.ts",
  "deliveryPasses.ts",
  "escalationPasses.ts",
  "unmanagedPrPass.ts",
] as const;
