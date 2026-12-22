// Operator design rulings on a PR (issue #1870).
//
// When an operator answers a convergence escalation that asks for a DESIGN decision — churn on a
// contested file, a "needs a closer look" verdict, or the round cap — that answer is a ruling every
// later review round and the closer-look assessor must follow. Before this, only the next round saw the
// answer (`answer` is cleared after one round), so a later round could silently undo it and a later
// operator could answer against it without knowing it existed.
//
// The ruling is the ANSWERED ESCALATION ROW itself (no parallel store): `pr.answer-escalation` stamps
// the ruling metadata on the `escalations` row it retires (migration 285) — and ONLY when the winning
// completion's auth identity is a human, so an agent completion can never create or change a ruling.
// Everything else is derived from those rows by this module:
//   • `designRulingKind` — which escalation questions are design decisions;
//   • `supersededRulingIds` — an answer replaces a ruling only by NAMING it (`supersedes R12`);
//   • `liveDesignRulings` / `designRulingsBrief` — the binding brief handed to every agent round;
//   • `withDesignRulings` / `stripDesignRulings` — the section shown on a new escalation, and its
//     removal before anything keys on the question text (adjudication fingerprints, ruling questions).
import type { DataLayer, GatewayDataSource } from "@nanobpm/urban";
import { isCapEscalationQuestion } from "./capReconcile.ts";
import { assessmentHeadFromQuestion, NEEDS_CLOSER_LOOK } from "./humanAssessment.ts";

/** The escalation kinds whose operator answer is a design ruling. */
export type DesignRulingKind = "churn" | "closer-look" | "round-cap";

/** The fixed lead of the churn escalation question (`churnQuestion`, app/roundChurn.ts). */
export const CHURN_QUESTION_PREFIX = "Convergence is not converging:";

/** Pure: the design-ruling kind of an escalation question, or undefined when its answer is not a
 *  design ruling (e.g. a scope question, an infrastructure fault, a free-form agent question). */
export function designRulingKind(question: string | null | undefined): DesignRulingKind | undefined {
  if (typeof question !== "string") return undefined;
  const q = stripDesignRulings(question).trimStart();
  if (q.startsWith(CHURN_QUESTION_PREFIX)) return "churn";
  if (isCapEscalationQuestion(q)) return "round-cap";
  if (assessmentHeadFromQuestion(q) !== null) return "closer-look";
  if (q.startsWith("Convergence blocked:") && q.toLowerCase().includes(NEEDS_CLOSER_LOOK)) return "closer-look";
  return undefined;
}

/** Pure: the contested file a churn question names (`` on `path` across ``), or undefined. */
export function designRulingFile(question: string | null | undefined): string | undefined {
  if (typeof question !== "string") return undefined;
  const m = /finding\(s\) on `([^`\n]+)` across/u.exec(question);
  return m ? m[1] : undefined;
}

/** The public id of a ruling, derived from its escalation row id. */
export function rulingId(escalationId: number): string {
  return `R${escalationId}`;
}

/** Pure: the ruling ids an answer EXPLICITLY replaces. Only a named reference counts —
 *  `supersedes R12`, `replaces R12`, `overrides ruling R12` (several may be listed: `supersedes R12, R14`).
 *  An answer that merely contradicts a ruling without naming it replaces nothing: both stay live. */
export function supersededRulingIds(answer: string | null | undefined): number[] {
  if (typeof answer !== "string") return [];
  const out = new Set<number>();
  const re = /\b(?:supersedes?|replaces?|overrides?)\s+(?:rulings?\s+)?((?:R\d+(?:\s*(?:,|and|&)\s*)?)+)/giu;
  for (const m of answer.matchAll(re)) {
    for (const id of m[1].matchAll(/R(\d+)/giu)) out.add(Number(id[1]));
  }
  return [...out].filter((n) => Number.isSafeInteger(n) && n > 0);
}

/** One ruling, as read from its escalation row. */
export interface DesignRuling {
  id: number;
  kind: string;
  round: number;
  file: string | null;
  by: string;
  at: string | null;
  answer: string;
  /** The escalation row id of the ruling that explicitly replaced this one; null while live. */
  supersededBy: number | null;
}

interface RulingRow {
  id: unknown;
  pr_key: unknown;
  status: unknown;
  round_no: unknown;
  answer: unknown;
  answered_at: unknown;
  ruling_by: unknown;
  ruling_kind: unknown;
  ruling_file: unknown;
  ruling_superseded_by: unknown;
}

function toRuling(r: RulingRow): DesignRuling | undefined {
  if (typeof r.id !== "number" || typeof r.ruling_by !== "string" || r.ruling_by.trim() === "") return undefined;
  if (typeof r.answer !== "string" || r.answer.trim() === "") return undefined;
  return {
    id: r.id,
    kind: typeof r.ruling_kind === "string" ? r.ruling_kind : "design",
    round: typeof r.round_no === "number" ? r.round_no : 0,
    file: typeof r.ruling_file === "string" && r.ruling_file !== "" ? r.ruling_file : null,
    by: r.ruling_by,
    at: typeof r.answered_at === "string" ? r.answered_at : null,
    answer: r.answer.trim(),
    supersededBy: typeof r.ruling_superseded_by === "number" ? r.ruling_superseded_by : null,
  };
}

/** The narrow read surface the ruling reads need — satisfied by the DataLayer and by a transaction
 *  handle, so a caller can read inside its own transaction. */
export interface RulingReader {
  table<R extends object>(name: string, key?: string): { find(where: Partial<R>): Promise<R[]> };
}

/** Every ruling recorded on `prKey`, oldest first — live AND replaced (the history). */
export async function designRulingHistory(data: DataLayer | RulingReader, prKey: string, on?: RulingReader): Promise<DesignRuling[]> {
  const src: RulingReader = on ?? data;
  const rows = await src.table<RulingRow>("escalations", "id").find({ pr_key: prKey, status: "answered" });
  return rows
    .filter((r) => r.ruling_by !== null && r.ruling_by !== undefined)
    .map(toRuling)
    .filter((r): r is DesignRuling => r !== undefined)
    .sort((a, b) => a.id - b.id);
}

/** The live (not explicitly replaced) rulings on `prKey`, oldest first. */
export async function liveDesignRulings(data: DataLayer | RulingReader, prKey: string, on?: RulingReader): Promise<DesignRuling[]> {
  return (await designRulingHistory(data, prKey, on)).filter((r) => r.supersededBy === null);
}

/** Record the operator's answer to escalation `escalationId` as a design ruling, and mark the rulings
 *  it explicitly names as replaced. A no-op unless the question is a design-ruling kind and the
 *  answerer is a HUMAN (`adjudicatorKind`, from the completion's auth identity — never text or agent
 *  output). Only a live ruling on the SAME PR, older than this one, can be replaced. Runs on the
 *  caller's transaction so the ruling commits with the escalation's retirement. */
export async function recordDesignRuling(
  db: GatewayDataSource,
  input: { prKey: string; escalationId: number; question: string; answer: string | undefined; adjudicatorId: string | undefined; adjudicatorKind: string | undefined },
): Promise<boolean> {
  const kind = designRulingKind(input.question);
  const by = input.adjudicatorId?.trim();
  if (kind === undefined || input.adjudicatorKind?.trim() !== "human" || !by) return false;
  if (typeof input.answer !== "string" || input.answer.trim() === "") return false;
  await db.exec(`UPDATE "escalations" SET "ruling_by" = ?, "ruling_kind" = ?, "ruling_file" = ? WHERE "id" = ? AND "pr_key" = ?`, [
    by,
    kind,
    designRulingFile(input.question) ?? null,
    input.escalationId,
    input.prKey,
  ]);
  for (const old of supersededRulingIds(input.answer)) {
    if (old >= input.escalationId) continue;
    await db.exec(
      `UPDATE "escalations" SET "ruling_superseded_by" = ? WHERE "id" = ? AND "pr_key" = ? AND "ruling_by" IS NOT NULL AND "ruling_superseded_by" IS NULL`,
      [input.escalationId, old, input.prKey],
    );
  }
  return true;
}

function describe(r: DesignRuling): string {
  const where = r.file ? ` on \`${r.file}\`` : "";
  const when = r.at ? ` at ${r.at}` : "";
  const answer = r.answer.replace(/\r?\n/gu, "\n  ");
  return `- **${rulingId(r.id)}** (${r.kind}${where}, round ${r.round}, by ${r.by}${when}): ${answer}`;
}

/** Pure: the binding brief appended to every review round and the closer-look assessor. Empty when
 *  there is no live ruling. Replaced rulings are listed by id only, so an agent never follows one. */
export function designRulingsBrief(history: readonly DesignRuling[]): string {
  const live = history.filter((r) => r.supersededBy === null);
  if (live.length === 0) return "";
  const replaced = history.filter((r) => r.supersededBy !== null).map((r) => `${rulingId(r.id)} → ${rulingId(r.supersededBy ?? 0)}`);
  return [
    "",
    "",
    "---",
    "",
    "## Binding operator design rulings",
    "",
    "The operator has already decided these design questions on this PR. They are BINDING for this and every later round:",
    "do not reopen them, and do not pick a different design. If you cannot follow a ruling (a reviewer finding or CI",
    "requires going against it), do NOT choose another design — escalate (`status: \"needs_input\"`) and name the ruling",
    "(e.g. R12) and why it cannot be followed.",
    "",
    ...live.map(describe),
    ...(replaced.length > 0 ? ["", `Replaced (history only — do not follow): ${replaced.join(", ")}`] : []),
  ].join("\n");
}

/** The heading that delimits the rulings section on an escalation question. */
export const DESIGN_RULINGS_SECTION = "\n\n---\nLive design rulings on this PR";

/** Pure: an escalation question with the live rulings appended, so whoever answers sees what was
 *  already decided and how to replace a ruling explicitly. Unchanged when there are none. */
export function withDesignRulings(question: string, live: readonly DesignRuling[]): string {
  const base = stripDesignRulings(question);
  if (live.length === 0) return base;
  return [
    `${base}${DESIGN_RULINGS_SECTION} (binding on every later round; your answer adds a new ruling and both stay live unless you write "supersedes R<id>"):`,
    ...live.map(describe),
  ].join("\n");
}

/** Pure: the question without its rulings section — what everything that keys on question text uses. */
export function stripDesignRulings(question: string): string {
  const at = question.indexOf(DESIGN_RULINGS_SECTION);
  return at < 0 ? question : question.slice(0, at);
}
