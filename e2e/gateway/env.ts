// The gateway E2E's environment builders, kept pure so a unit test can prove the cases are hermetic:
// nothing in the runner's shell may change an app's agentic mode or the recorder's behaviour.

/**
 * Every input that selects the app's agentic mode (main.ts: `NANO_AGENTIC_SECRET`, its fallback
 * `NANO_PR_WEBHOOK_SECRET`, and `NANO_AGENTIC`) plus the recorder's hide switch. Each case pins all of
 * them; an empty value reads as unset (`envVar` trims), so a case that omits one runs without it.
 */
export const AGENTIC_MODE_KEYS = [
  "NANO_AGENTIC",
  "NANO_AGENTIC_SECRET",
  "NANO_PR_WEBHOOK_SECRET",
  "NWF_E2E_HIDE_AGENTIC_MODE",
] as const;

/** The project env for one app case: the shared pins, every mode key cleared, then the case's own. */
export function appCaseEnv(shared: Record<string, string>, caseEnv: Record<string, string>): Record<string, string> {
  const cleared: Record<string, string> = {};
  for (const k of AGENTIC_MODE_KEYS) cleared[k] = "";
  return { ...shared, ...cleared, ...caseEnv };
}

/**
 * The gateway's env: the runner's env minus every config-family key (app/contracts.ts), the test's
 * own `NWF_E2E_*` switches, the runtime's `URBAN_*` overrides (e.g. `URBAN_BIND=all`, which makes the
 * agentic channel refuse startup once `NANO_AGENTIC_ALLOW_WIDE_BIND` is stripped) and GitHub tokens, so the supervised apps inherit none of them.
 */
export function gatewayEnv(parent: NodeJS.ProcessEnv, own: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  for (const k of Object.keys(env)) {
    if (/^(NANO_|NANOBPMN_|CAMUNDA_|ZEEBE_|PR_REVIEW_|NWF_E2E_|URBAN_)/.test(k) || ["GITHUB_TOKEN", "GH_TOKEN"].includes(k)) {
      delete env[k];
    }
  }
  return { ...env, ...own };
}
