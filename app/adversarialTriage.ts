// Adversarial-review triage (issue #1361) — the ONE canonical split of a `senior:adversarial-review`
// pass's findings into what re-dispatches `review-round` and what does not.
//
// Every non-blank adversarial finding used to re-dispatch review-round (a new head, a new Copilot
// review, often a new escalation), and the "was the whole class fixed?" stance never runs out on
// hardening surfaces. So a pass's findings are now severity-gated:
//   • BLOCKING — correctness, security, data loss or a broken contract within this round's diff.
//     Only these re-dispatch review-round.
//   • MINOR — everything else. Posted once as a PR note, never a re-dispatch.
// Findings against GENERATED files (`*.gen.*`, `nano-generated/`, `generated/` dirs) are dropped
// outright: a generated artifact is fixed at its generator, never by hand-editing the output.
//
// Pure functions only — the `pr.adversarial-triage` worker (workers/adversarial-triage/worker.ts)
// owns the side effects (the PR note and the metrics row).

export type AdversarialSeverity = "blocking" | "minor";

export interface AdversarialFinding {
  readonly text: string;
  readonly severity: AdversarialSeverity;
  readonly path: string | null;
}

export interface AdversarialTriage {
  readonly blocking: readonly AdversarialFinding[];
  readonly minor: readonly AdversarialFinding[];
  /** Findings dropped because they target a generated file. */
  readonly generated: readonly AdversarialFinding[];
}

/** Severity tags that gate a re-dispatch. An UNTAGGED finding is treated as blocking (fail closed:
 * an older prompt revision, or an agent that forgot the tag, never silently loses a real defect). */
const BLOCKING_TAGS = new Set(["blocking", "blocker", "critical", "high", "severe", "security"]);
const MINOR_TAGS = new Set(["minor", "medium", "low", "nit", "info", "style", "suggestion"]);

/** A trailing `(tag)` / `[tag]` severity marker, or a leading `[tag]` / `tag:` one. */
const TRAILING_TAG = /[([]\s*([a-z-]+)\s*[)\]]\s*\.?\s*$/i;
const LEADING_TAG = /^\s*(?:[([]\s*([a-z-]+)\s*[)\]]|([a-z-]+)\s*:)\s+/i;

/** The path a finding names (`path:line: …` or `path: …`), or null. */
const PATH_PREFIX = /^\s*(?:[([][a-z-]+[)\]]\s*)?`?([\w./@+\-[\]()~$%,=]+\.[\w]+|[\w./@+\-[\]()~$%,=]+\/[\w.@+\-[\]()~$%,=]+)`?(?::\d+(?:-\d+)?)?:/i;

/** Whether `path` is a generated artifact the adversarial stage must not review (issue #1361 §3). */
export function isGeneratedPath(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (/(^|\/)[^/]*\.gen\.[^/]+$/.test(p)) return true;
  if (/(^|\/)[^/]*\.generated\.[^/]+$/.test(p)) return true;
  if (/(^|\/)(nano-generated|generated|__generated__)\//.test(p)) return true;
  return false;
}

function tagSeverity(tag: string | undefined): AdversarialSeverity | null {
  if (!tag) return null;
  const t = tag.toLowerCase();
  if (BLOCKING_TAGS.has(t)) return "blocking";
  if (MINOR_TAGS.has(t)) return "minor";
  return null;
}

function classifyLine(line: string): AdversarialFinding {
  const text = line.trim();
  let severity: AdversarialSeverity | null = null;
  let path: string | null = null;
  // A structured (JSON object) finding — `adversarialFindings` may arrive as a list of objects the
  // model output mapping `to json`s line by line.
  if (text.startsWith("{")) {
    try {
      const obj: unknown = JSON.parse(text);
      if (obj !== null && typeof obj === "object") {
        const sev = Reflect.get(obj, "severity");
        severity = tagSeverity(typeof sev === "string" ? sev : undefined);
        const p = Reflect.get(obj, "path") ?? Reflect.get(obj, "file");
        path = typeof p === "string" && p.trim() !== "" ? p.trim() : null;
      }
    } catch {
      // not JSON after all — fall through to the text heuristics
    }
  }
  if (severity === null) {
    const trailing = TRAILING_TAG.exec(text);
    severity = tagSeverity(trailing?.[1]);
  }
  if (severity === null) {
    const leading = LEADING_TAG.exec(text);
    severity = tagSeverity(leading?.[1] ?? leading?.[2]);
  }
  if (path === null) {
    // Strip a recognised leading severity marker (`[blocking]`, `blocking:` …) before extracting the
    // path, so every leading-marker form yields the same path (a generated-file finding tagged
    // `blocking:` must still be dropped). An unrecognised `word:` prefix is left alone — it may be
    // the path itself.
    const leading = LEADING_TAG.exec(text);
    const body = leading && tagSeverity(leading[1] ?? leading[2]) !== null ? text.slice(leading[0].length) : text;
    const m = PATH_PREFIX.exec(body);
    path = m?.[1] ?? null;
  }
  return { text, severity: severity ?? "blocking", path };
}

/** Split a pass's raw `adversarialFindings` (one finding per line) by severity, dropping findings on
 * generated files. `minorExtra` folds in a separately-reported minor list (`adversarialMinor`). */
export function triageAdversarialFindings(raw: string | null | undefined, minorExtra?: string | null): AdversarialTriage {
  const blocking: AdversarialFinding[] = [];
  const minor: AdversarialFinding[] = [];
  const generated: AdversarialFinding[] = [];
  const place = (f: AdversarialFinding) => {
    if (f.path !== null && isGeneratedPath(f.path)) generated.push(f);
    else if (f.severity === "blocking") blocking.push(f);
    else minor.push(f);
  };
  for (const line of (raw ?? "").split("\n")) {
    if (line.trim() === "") continue;
    place(classifyLine(line));
  }
  for (const line of (minorExtra ?? "").split("\n")) {
    if (line.trim() === "") continue;
    // An explicitly-minor channel is minor regardless of any tag in the text.
    place({ ...classifyLine(line), severity: "minor" });
  }
  return { blocking, minor, generated };
}

/** Hidden marker on the minor-findings PR note so the note is attributable to the app. */
export const ADVERSARIAL_MINOR_MARKER = "<!-- nano-adversarial-minor -->";

/** The single PR note body carrying a pass's minor findings (null when there are none). */
export function minorFindingsNote(round: number, minor: readonly AdversarialFinding[]): string | null {
  if (minor.length === 0) return null;
  return [
    `**Adversarial review — minor findings (round ${round})**`,
    "",
    "These did not re-dispatch the review round (only blocking findings do). Address them here or file a `deferred-from-review` follow-up.",
    "",
    ...minor.map((f) => `- ${f.text}`),
    "",
    ADVERSARIAL_MINOR_MARKER,
    "<!-- nano-agent -->",
  ].join("\n");
}
