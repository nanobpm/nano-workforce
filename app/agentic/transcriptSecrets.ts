// nwf's own credentials, registered with the TranscriptStore so a transcript chunk that echoes one
// is redacted on append (`[REDACTED:<kind>]`, @nanobpm/agentic >= 0.16.1, issue #1208). The store
// already redacts the built-in secret shapes (GitHub token prefixes, bearer headers, …); this list
// adds the exact VALUES this host resolves, so an opaque shared secret is caught too.
import { type EnvKey, envContracts, isEnvKey, readEnv } from "../contracts.ts";

/** The declared env keys whose values are secrets — DERIVED from the contract registry's
 * `secret: true` metadata, so declaring a secret key there registers it for redaction too. */
export const TRANSCRIPT_SECRET_ENV_KEYS: readonly EnvKey[] = envContracts()
  .filter((c) => c.secret === true)
  .map((c) => c.name)
  .filter(isEnvKey);

/** The set, non-blank secret values for {@link TRANSCRIPT_SECRET_ENV_KEYS}. */
export function transcriptSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const out = new Set<string>();
  for (const key of TRANSCRIPT_SECRET_ENV_KEYS) {
    const value = readEnv(key, env);
    if (value) out.add(value);
  }
  return [...out];
}
