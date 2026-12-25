// Issue #1941: pins the merge-retry budget for app/mergeQueueRemovalScenario.test.ts BEFORE
// `serviceConfig.ts` evaluates, so the canonical classifier (`classifyMergeGroupEviction`, which caps at
// `MAX_MERGE_RETRIES + 1`) and the scenario's recorder and `decideEviction` share ONE cap. Imported
// first by that test; the unit-test runner gives each test file its own process.
process.env.NANO_PR_MAX_MERGE_RETRIES = "2";
