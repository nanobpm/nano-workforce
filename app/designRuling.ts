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
import { adjudicationFingerprint } from "./adjudications.ts";
import { isCapEscalationQuestion } from "./capReconcile.ts";
import { assessmentHeadFromQuestion, NEEDS_CLOSER_LOOK } from "./humanAssessment.ts";
import { markdownProseLines } from "./operatorFeedback.ts";
import { serialSection } from "./serialTx.ts";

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
  // Only the CURRENT question: an appended live-rulings section quotes older churn questions, whose
  // file must never be attributed to this ruling (#1899 review).
  const m = /finding\(s\) on `([^`\n]+)` across/u.exec(stripDesignRulings(question));
  return m ? m[1] : undefined;
}

/** The public id of a ruling, derived from its escalation row id. */
export function rulingId(escalationId: number): string {
  return `R${escalationId}`;
}

/** Pure: the ruling ids an answer EXPLICITLY replaces. Only an AFFIRMATIVE replacement directive on a
 *  line of its own counts — `supersedes R12`, `replaces rulings R3, R4 and R7`, `- overrides R12.` — so
 *  a mention inside prose (`Do not replace R12; keep the cache`), a negation, or a quote (`> supersedes
 *  R12`) never retires a ruling (Copilot review of #1899). An answer that merely contradicts a ruling
 *  without such a line replaces nothing: both stay live. */
export function supersededRulingIds(answer: string | null | undefined): number[] {
  if (typeof answer !== "string") return [];
  const out = new Set<number>();
  const re = /^[ \t]*(?:[-*][ \t]+)?(?:supersedes?|replaces?|overrides?)[ \t]+(?:rulings?[ \t]+)?(R\d+(?:[ \t]*(?:,|and|&)[ \t]*R\d+)*)[ \t]*\.?[ \t]*$/gimu;
  // Only rendered prose counts: a directive inside a fenced/indented code example, an HTML quote or
  // an inline-code span is an illustration, never a replacement (#1899 review).
  for (const m of markdownProseLines(answer).join("\n").matchAll(re)) {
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
  /** The decided question (its live-rulings section stripped), so the answer is interpretable later. */
  question: string;
  /** The escalation row id of the ruling that explicitly replaced this one; null while live. */
  supersededBy: number | null;
}

interface RulingRow {
  id: unknown;
  pr_key: unknown;
  status: unknown;
  question: unknown;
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
    question: typeof r.question === "string" ? stripDesignRulings(r.question).trim() : "",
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
  // An explicit transaction handle reads inside its own transaction; the default read is queued on the
  // process-wide serial queue so it never sees another handler's uncommitted ruling (#1899 review).
  const rows = on
    ? await on.table<RulingRow>("escalations", "id").find({ pr_key: prKey, status: "answered" })
    : await serialSection(() => data.table<RulingRow>("escalations", "id").find({ pr_key: prKey, status: "answered" }));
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
 *  it explicitly names as replaced. A no-op unless the answerer is a FIRST-HAND HUMAN (`adjudicatorKind`
 *  from the completion ledger, and not an auto-applied replay — never text or agent output).
 *  Trust boundary: that `human` kind is self-reported attribution (`completeUserTask` takes the
 *  answerer from the request body), not a verified caller identity. With auth disabled every caller
 *  is the operator, so this adds no new exposure; gating on the verified caller is issue #1910.
 *  A design-kind question always records a ruling; any other question (e.g. a round's free-form
 *  ruling-conflict `needs_input`) records one when its question names a live ruling of this PR (kept
 *  alongside it) or its answer explicitly replaces one. Only a live ruling on the SAME PR, older than this one, can be replaced, and its replayable
 *  adjudication is tombstoned with it. Runs on the caller's transaction so it commits with the
 *  escalation's retirement. */
export async function recordDesignRuling(
  db: GatewayDataSource,
  input: {
    prKey: string;
    escalationId: number;
    question: string;
    answer: string | undefined;
    adjudicatorId: string | undefined;
    adjudicatorKind: string | undefined;
    /** True when the winning completion is an auto-applied replay or a reverted completion. */
    notFirstHand?: boolean | undefined;
    /** The winning completion's ledger id, linked to a replacement adjudication it installs. */
    sourceCompletionId?: number | undefined;
  },
): Promise<boolean> {
  const by = input.adjudicatorId?.trim();
  if (input.adjudicatorKind?.trim() !== "human" || !by || input.notFirstHand === true) return false;
  if (typeof input.answer !== "string" || input.answer.trim() === "") return false;
  let replaced = 0;
  for (const old of supersededRulingIds(input.answer)) {
    if (old >= input.escalationId) continue;
    const rows = await db.query<{ question: unknown }>(
      `SELECT "question" FROM "escalations" WHERE "id" = ? AND "pr_key" = ? AND "ruling_by" IS NOT NULL AND "ruling_superseded_by" IS NULL`,
      [old, input.prKey],
    );
    if (rows.length === 0) continue;
    await db.exec(`UPDATE "escalations" SET "ruling_superseded_by" = ? WHERE "id" = ? AND "pr_key" = ? AND "ruling_superseded_by" IS NULL`, [
      input.escalationId,
      old,
      input.prKey,
    ]);
    // The replaced decision must not be replayed to a re-raised copy of its question (#1899 review).
    const q = rows[0]?.question;
    if (typeof q === "string" && adjudicationFingerprint(q) === adjudicationFingerprint(input.question)) {
      // The SAME question answered anew: the replacement answer becomes its replayable decision
      // (overwriting the old answer or reviving a tombstone), in this same transaction (#1899 review).
      await db.exec(
        `UPDATE "pr_adjudications" SET "answer" = ?, "adjudicated_by" = ?, "adjudicated_kind" = 'human', "adjudicated_at" = ?, "source_completion_id" = ?, "invalidated_at" = NULL WHERE "pr_key" = ? AND "question_fingerprint" = ?`,
        [input.answer.trim(), by, new Date().toISOString(), input.sourceCompletionId ?? null, input.prKey, adjudicationFingerprint(q)],
      );
    } else if (typeof q === "string") {
      await db.exec(`UPDATE "pr_adjudications" SET "invalidated_at" = ? WHERE "pr_key" = ? AND "question_fingerprint" = ? AND "invalidated_at" IS NULL`, [
        new Date().toISOString(),
        input.prKey,
        adjudicationFingerprint(q),
      ]);
    }
    replaced++;
  }
  // A ruling-conflict escalation (a round's free-form `needs_input` naming a live ruling it cannot
  // follow) is a design decision too: its answer is kept as a ruling ALONGSIDE the original, so the
  // conflicting decision is never lost; only an explicit directive retires the original (#1899 review).
  const conflict = replaced === 0 && (await namesLiveRuling(db, input.prKey, input.escalationId, input.question));
  const kind = designRulingKind(input.question) ?? (replaced > 0 || conflict ? "design" : undefined);
  if (kind === undefined) return false;
  await db.exec(`UPDATE "escalations" SET "ruling_by" = ?, "ruling_kind" = ?, "ruling_file" = ? WHERE "id" = ? AND "pr_key" = ?`, [
    by,
    kind,
    designRulingFile(input.question) ?? null,
    input.escalationId,
    input.prKey,
  ]);
  return true;
}

/** Whether the CURRENT question (its live-rulings section stripped) names a live, older ruling of `prKey`. */
async function namesLiveRuling(db: GatewayDataSource, prKey: string, escalationId: number, question: string): Promise<boolean> {
  const ids = [...stripDesignRulings(question).matchAll(/\bR(\d+)\b/gu)].map((m) => Number(m[1])).filter((n) => Number.isSafeInteger(n) && n > 0 && n < escalationId);
  for (const id of new Set(ids)) {
    const rows = await db.query<{ id: unknown }>(
      `SELECT "id" FROM "escalations" WHERE "id" = ? AND "pr_key" = ? AND "ruling_by" IS NOT NULL AND "ruling_superseded_by" IS NULL`,
      [id, prKey],
    );
    if (rows.length > 0) return true;
  }
  return false;
}

function describe(r: DesignRuling): string {
  const where = r.file ? ` on \`${r.file}\`` : "";
  const when = r.at ? ` at ${r.at}` : "";
  const answer = r.answer.replace(/\r?\n/gu, "\n  ");
  // The FULL decided question: a cut could drop the option an answer like `(c)` refers to (#1899 review).
  const q = r.question;
  const question = q === "" ? "" : `\n  Question: ${q.replace(/\r?\n/gu, "\n  ")}\n  Answer:`;
  return `- **${rulingId(r.id)}** (${r.kind}${where}, round ${r.round}, by ${r.by}${when}):${question} ${answer}`;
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
    "(e.g. R12) and why it cannot be followed. The operator replaces it by answering with a line `supersedes R12`.",
    "",
    ...live.map(describe),
    ...(replaced.length > 0 ? ["", `Replaced (history only — do not follow): ${replaced.join(", ")}`] : []),
    ...classModeBrief(live),
  ].join("\n");
}

/** The heading of the class-mode section (issue #1871) — a fixed string tests and prompts key on. */
export const CLASS_MODE_HEADING = "## Class mode — address the class of defect, not single findings";

/** The role scope of the class-mode section: the rulings brief is also the read-only closer-look
 *  assessor's appendPrompt, which must not edit the PR or change its result contract (#1913 review). */
export const CLASS_MODE_SCOPE =
  "This section applies ONLY to a review-round agent (`senior:pr-review`). A read-only role (e.g. the closer-look assessor) must ignore it: make no edits and keep its own result contract — the rulings above still bind it.";

/** Pure: the class-mode lines added to the rulings brief once a churn escalation has been answered
 *  (issue #1871). After churn, patching each reported form only feeds the reviewer more to find, so the
 *  round must name the defect class and either remove it by design or state the limit it accepts. Empty
 *  when no live ruling is a churn ruling. */
export function classModeBrief(live: readonly DesignRuling[]): string[] {
  const churn = live.filter((r) => r.kind === "churn");
  if (churn.length === 0) return [];
  const files = [...new Set(churn.map((r) => r.file).filter((f): f is string => f !== null))];
  const where = files.length > 0 ? ` (churned: ${files.map((f) => `\`${f}\``).join(", ")})` : "";
  return [
    "",
    CLASS_MODE_HEADING,
    "",
    CLASS_MODE_SCOPE,
    "",
    `A churn escalation on this PR was answered${where}, so this round runs in CLASS mode. Before editing:`,
    "1. State the CLASS of defect behind the recent findings (the shared cause, not the individual reported forms).",
    "2. Either REMOVE the class by design (so no further form of it can exist), or ACCEPT A LIMIT: state the",
    "   limit (threat model / scope boundary) and why it is acceptable.",
    "Patching only the reported form is NOT a valid result. Record both in your `summary` on lines of their own:",
    "`Defect class: <the class>` and `Choice: removed — <how>` or `Choice: accepted limit — <the limit and why>`.",
    "Your `summary` is NOT carried into later rounds, so an accepted limit must also be PERSISTED: add it to",
    "the PR body under a `## Accepted limits` section (edit it with `gh pr edit --body-file`), and read that",
    "section at the start of every later round — it is the binding statement later rounds respect.",
    "A later finding outside an accepted limit is answered by a reply citing the limit (a line starting",
    "`nano-scope-limit: <the limit>`) and its thread resolved — it does not need another fix.",
  ];
}

/** The heading that delimits the rulings section on an escalation question. */
export const DESIGN_RULINGS_SECTION = "\n\n---\nLive design rulings on this PR";

/** Pure: an escalation question with the live rulings appended, so whoever answers sees what was
 *  already decided and how to replace a ruling explicitly. Unchanged when there are none. */
export function withDesignRulings(question: string, live: readonly DesignRuling[]): string {
  const base = stripDesignRulings(question);
  if (live.length === 0) return base;
  return [
    `${base}${DESIGN_RULINGS_SECTION} (binding on every later round; your answer adds a new ruling and both stay live unless your answer has a line of its own reading "supersedes R<id>"):`,
    ...live.map(describe),
  ].join("\n");
}

/** Pure: the question without its rulings section — what everything that keys on question text uses. */
export function stripDesignRulings(question: string): string {
  const at = question.indexOf(DESIGN_RULINGS_SECTION);
  return at < 0 ? question : question.slice(0, at);
}
