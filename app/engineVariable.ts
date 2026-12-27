// Single-variable engine read. A leaf module, so any engine reader can use it without an import cycle.
import { type EngineAuth, engineFetch } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";

/**
 * Fetch a variable's FULL value from the engine (`GET /variables/{variableKey}`), for a row the search
 * clipped (`isTruncated`). The urban `EngineClient` exposes no single-variable read, so this goes to the
 * canonical engine REST address directly. Answers `undefined` on any failure or a still-clipped answer —
 * the caller then treats the value as unknown, never as its clipped preview.
 */
export async function fetchFullVariableValue(
  variableKey: string,
  /** `auth` defaults to the ONE engine auth provider (`app/engineAuth.ts`, issue #1122); `fetchImpl` is a test seam. */
  /** `restAddress` overrides the canonical engine address (a poll's explicit `EngineRest` context). */
  opts: { auth?: EngineAuth; fetchImpl?: typeof fetch; restAddress?: string } = {},
): Promise<string | undefined> {
  try {
    const base = (opts.restAddress ?? resolveEngineAddress().restAddress).replace(/\/+$/, "");
    const res = await engineFetch(
      `${base}/variables/${encodeURIComponent(variableKey)}`,
      { signal: AbortSignal.timeout(10_000) },
      { auth: opts.auth, fetchImpl: opts.fetchImpl },
    );
    if (!res.ok) return undefined;
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null || !("value" in body)) return undefined;
    if ("isTruncated" in body && body.isTruncated === true) return undefined;
    const { value } = body;
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
}
