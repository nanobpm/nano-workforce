// Shared by the gateway E2E and its app preload (`upgrade-recorder.ts`): importing the preload itself
// would patch `http.Server` in the test process, so the one constant lives here.

/** Query flag marking the test's readiness probe of `/agentic/mode`; the preload never hides it. */
export const READINESS_QUERY = "nwf-e2e-ready=1";
