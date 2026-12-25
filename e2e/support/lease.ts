// Show a parked agent job as LEASED on the engine's job search, the way the live engine does.
//
// The live `/v2/jobs/search` reports a leased job as `CREATED` with its `worker`; a queued one has none.
// The testkit engine never reports a `worker`, so every parked job reads as queued. Since issue #891 the
// SLA check trusts that live answer over the activation ledger (queued work is never cancelled), so a
// scenario about a CLAIMED job must show the claim on the engine as well as on the ledger.
import type { TestApp } from "@nanobpm/urban-testkit";

const leases = new WeakMap<TestApp["engine"], Map<string, string>>();

/** From now on, `app.engine.searchJobs` reports `jobKey` as leased by `worker`. Another job (a retry of the
 * same task included) stays queued until it is leased itself. */
export function showJobLeased(app: TestApp, jobKey: string, worker: string): void {
  const { engine } = app;
  let held = leases.get(engine);
  if (held === undefined) {
    const byJob = new Map<string, string>();
    const search = engine.searchJobs.bind(engine);
    engine.searchJobs = async (filter) => {
      const { worker: wanted, ...rest } = filter ?? {};
      const jobs = (await search(rest)).map((job) => {
        const holder = job.state === "CREATED" ? byJob.get(job.jobKey) : undefined;
        return holder === undefined ? job : { ...job, worker: holder };
      });
      return wanted === undefined ? jobs : jobs.filter((job) => job.worker === wanted);
    };
    leases.set(engine, byJob);
    held = byJob;
  }
  held.set(jobKey, worker);
}
