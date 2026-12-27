// Declared agent id (issue #2024): the OPTIONAL `X-Nano-Agent-Id` request header an agent sends to say
// which agent it is (e.g. `nano-coder:release-steward`). It is a CLAIM, never a credential: it is
// recorded and shown next to the verified identity (`app/identity.ts`) but must never affect
// authorization, operator checks, escalation ownership, or whether an acceptance counts. It never
// fills or overrides `submittedBy` / `answeredBy`.
//
// This module is the ONE parser of the header and the ONE renderer of it into GitHub comment text.

/** The request header carrying the declared agent id (HTTP headers are case-insensitive). */
export const DECLARED_AGENT_HEADER = "X-Nano-Agent-Id";

/** 1–128 characters from `[A-Za-z0-9._:/@-]`. */
const DECLARED_AGENT_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;

/** Pure: the validated declared agent id, or null when absent or invalid. */
export function parseDeclaredAgent(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  return DECLARED_AGENT_RE.test(v) ? v : null;
}

interface HeaderSource {
  headers?: { get(name: string): string | null } | null;
}

/** The declared agent id of a request, or null. An invalid value is ignored with a log warning and
 *  never fails the request. */
export function declaredAgentOf(req: HeaderSource | null | undefined, log?: { warn: (msg: string, meta?: Record<string, unknown>) => void }): string | null {
  let raw: string | null = null;
  try {
    raw = req?.headers?.get(DECLARED_AGENT_HEADER) ?? null;
  } catch {
    raw = null;
  }
  if (raw === null || raw.trim() === "") return null;
  const parsed = parseDeclaredAgent(raw);
  if (parsed === null) {
    // Never echo the raw value: it is caller-controlled and may be arbitrarily long.
    (log ?? { warn: (m: string) => console.warn(`[declared-agent] ${m}`) }).warn(`ignoring invalid ${DECLARED_AGENT_HEADER} header (expected 1-128 chars of [A-Za-z0-9._:/@-])`, { length: raw.length });
  }
  return parsed;
}

/** The label a surface shows next to a declared id, so it never reads as a verified identity. */
export const DECLARED_AGENT_LABEL = "agent (declared)";

/** Pure: the GitHub comment line naming the declared agent, or "" when there is none. The value is
 *  re-validated and rendered inside a code span (its charset has no backtick), so it cannot inject
 *  markdown, @mention anyone or start a marker line. */
export function declaredAgentCommentLine(declaredAgent: string | null | undefined): string {
  const v = parseDeclaredAgent(declaredAgent);
  return v === null ? "" : `Requested by ${DECLARED_AGENT_LABEL}: \`${v}\` (self-declared, not verified)`;
}

/** Pure: `body` with the declared-agent line appended (unchanged when there is none). Existing markers
 *  in `body` are left exactly as they are. */
export function withDeclaredAgentLine(body: string, declaredAgent: string | null | undefined): string {
  const line = declaredAgentCommentLine(declaredAgent);
  return line === "" ? body : `${body}\n\n${line}`;
}
