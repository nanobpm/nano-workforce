// Operator feedback — the ONE derivation of "trusted human feedback the run must address" (issue #985).
//
// Operators use the issue and the PR as the shared bus (scope corrections, "also handle X", a
// maintainer's change request). Before #985 that feedback was silently dropped: the implement prompt
// read the issue with plain `gh issue view` (body + a comment COUNT, not the comments), and the
// convergence gate only consulted PR review threads and Copilot advisories — so a run converged and
// merged with an operator's comment unaddressed.
//
// Two layers, both derived from THIS module so they cannot drift apart:
//   1. Read comments at the start — `issueReadCommand` is the single form every agent-facing issue
//      read instruction uses (`gh issue view <n> -R <repo> --json title,body,state,labels,comments`).
//   2. Treat new trusted feedback as review feedback — `deriveOperatorFeedback` is the single function
//      the converge gate uses BOTH to block convergence (unacknowledged items) AND to render the brief
//      injected into the review-round agent's prompt (`renderOperatorFeedbackBrief`).
//
// Feedback sources, all treated the same:
//   • issue comments on each issue the PR CLOSES (closing keyword), posted after the run started;
//   • PR conversation comments (the PR is created by the run, so every one post-dates the start);
//   • unresolved PR review THREADS whose root author is a trusted human (not a bot such as Copilot);
//   • submitted PR REVIEW BODIES (`COMMENTED` / `CHANGES_REQUESTED`) by a trusted human, submitted
//     after the run started (issue #1039 — the "Submit review" summary with no inline comments).
// An item is acknowledged by a line STARTING with `nano-ack: issuecomment-<id>` (a review body:
// `nano-ack: review-<id>`) in a trusted-author comment on the issue or the PR conversation (a review
// thread is acknowledged by RESOLVING it). An
// unacknowledged item blocks convergence on the RECOVERABLE (ack-only) route: re-enter the round
// agent within the existing `ackRetryMax` budget, then escalate to a human.
//
// Epic slices (decision, documented in the PR): only issues the PR CLOSES are scanned. An epic slice
// links its parent with a non-closing `Part of #N`, so the parent epic's comments are ADVISORY for a
// slice — every slice still reads them at start (`issueReadCommand`), but they do not gate each slice's
// convergence (a single epic comment cannot sensibly block N unrelated slices; an operator who needs
// a slice to change comments on its PR, which IS gated).

import { isAckThread } from "./github.ts";
import { parseIssue } from "./issueParse.ts";
import { ISSUE_PR_LINK_MARKER_PREFIX, type IssueComment } from "./issuePrLink.ts";
import { markdownRefText, trimChars } from "./markdownRefs.ts";

/** The ONE agent-facing issue-read command: reads the body AND every comment. Plain `gh issue view`
 *  prints only a comment count, which is how operator comments were silently dropped (#985); and
 *  `--comments` without a TTY (always the case for an agent job) prints ONLY the comments, dropping
 *  the title and body (#1464). A `--json` read selects both explicitly, TTY or not. */
export function issueReadCommand(issueNumber: number | string, repo: string): string {
  return `gh issue view ${issueNumber} -R ${repo} --json title,body,state,labels,comments`;
}

/** The claim comment prefix the implement agent posts on a first run (resources/prompts/feature.md).
 *  Its earliest occurrence is the run's start time on the issue. */
export const CLAIM_COMMENT_PREFIX = "🤖 Starting work on this issue";

/** The line-stable acknowledgement marker for an operator comment. */
export function feedbackAckMarker(commentId: number): string {
  return `nano-ack: issuecomment-${commentId}`;
}

/** The line-stable acknowledgement marker for a submitted PR review body (issue #1039). */
export function reviewAckMarker(reviewId: number): string {
  return `nano-ack: review-${reviewId}`;
}

// A DEDICATED acknowledgement line: the marker must START a (non-quoted) line. A marker merely
// mentioned mid-sentence ("You posted nano-ack: issuecomment-42, but …") or quoted (`> nano-ack: …`)
// is NOT an ack — that is corrective feedback and must still gate.
const ACK_LINE_RE = /^nano-ack:\s*(issuecomment|review)-(\d+)\b/;

type AckKind = "issuecomment" | "review";

function ackLines(body: string): { kind: AckKind; id: number }[] {
  const out: { kind: AckKind; id: number }[] = [];
  for (const line of body.split("\n")) {
    const m = line.trim().match(ACK_LINE_RE);
    if (m) out.push({ kind: m[1] === "review" ? "review" : "issuecomment", id: Number(m[2]) });
  }
  return out;
}

function parseAcks(bodies: string[], kind: AckKind): Set<number> {
  const out = new Set<number>();
  for (const b of bodies) for (const a of ackLines(b)) if (a.kind === kind) out.add(a.id);
  return out;
}

/** Every comment id acknowledged by a dedicated `nano-ack: issuecomment-<id>` line in the bodies. */
export function parseFeedbackAcks(bodies: string[]): Set<number> {
  return parseAcks(bodies, "issuecomment");
}

/** Every review id acknowledged by a dedicated `nano-ack: review-<id>` line in the bodies. */
export function parseReviewAcks(bodies: string[]): Set<number> {
  return parseAcks(bodies, "review");
}

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** A bot login (`…[bot]`, or the Copilot display login). */
export function isBotLogin(login: string): boolean {
  return login.endsWith("[bot]") || login === "Copilot";
}

/** A trusted human author: repo owner / org member / collaborator, never a bot. */
export function isTrustedAuthor(association: string | null | undefined, login: string | null | undefined): boolean {
  if (!login || isBotLogin(login)) return false;
  return TRUSTED_ASSOCIATIONS.has(String(association ?? "").toUpperCase());
}

/** The hidden marker on the app-owned "scope reduced by agent decision" note (app/scopeDecision.ts,
 *  issue #1108). The note is posted under the operator's credentials, so it is recognised as the run's
 *  own comment by this marker — never as unacknowledged operator feedback (Copilot review of #1109). */
export const SCOPE_DECISION_NOTE_MARKER = "<!-- nwf:scope-agent-decision -->";

/** The hidden marker on the app-owned auto-accept PR comment (issue #1133, app/autoAccept.ts) — the
 *  run's own comment, posted under the operator's credentials, never operator feedback. */
export const AUTO_ACCEPT_NOTE_MARKER = "<!-- nwf:auto-accept -->";

/** The hidden attribution marker every agent puts in each GitHub comment, reply or review body it
 *  posts (issue #1156). Agents post under the operator's own gh credentials, so authorship cannot tell
 *  an agent's reply (e.g. to a Copilot verdict) from free-form operator feedback — this marker does.
 *  The agent prompts that post comments instruct it (guarded by app/operatorFeedback.test.ts). */
export const NANO_AGENT_COMMENT_MARKER = "<!-- nano-agent -->";

/** The pre-existing agent-attribution header some agents already emit (e.g. agent notes on linked
 *  issues/PRs) — recognised as the same attribution (Copilot review of #1173). */
export const NANO_AGENT_ATTRIBUTION_MARKER = "<!-- nano-agent-attribution -->";

/** True when a line of `body` is exactly an agent-attribution marker (whitespace-trimmed). A quoted
 *  (`> <!-- nano-agent -->`) or inline mention does NOT count, so an operator quoting the marker in a
 *  correction never hides that correction from the feedback gate. */
export function hasAgentAttributionLine(body: string): boolean {
  for (const l of markdownProseLines(body)) {
    const t = l.trim();
    if (t === NANO_AGENT_COMMENT_MARKER || t === NANO_AGENT_ATTRIBUTION_MARKER) return true;
  }
  return false;
}

const HTML_BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul|pre|script|style|textarea";
const PARAGRAPH_INTERRUPT = new RegExp(
  `^ {0,3}(#{1,6}(\\s|$)|([-*_])( *\\3){2,} *$|[-+*]\\s+\\S|0{0,8}1[.)](\\s+\\S)|<!--|<\\?|<![A-Za-z]|<!\\[CDATA\\[|</?(${HTML_BLOCK_TAGS})(?=[\\s/>]|$))`,
  "i",
);

/** True when `line` opens a Markdown block (heading, thematic break, any list item, blockquote, code
 *  fence, HTML block) — a paragraph boundary, so it is never a soft-wrap continuation of the line
 *  before it. Extends {@link PARAGRAPH_INTERRUPT} with every list ordinal and quotes/fences (issue #1749). */
export function startsMarkdownBlock(line: string): boolean {
  return PARAGRAPH_INTERRUPT.test(line) || /^ {0,3}(?:\d{1,9}[.)](?:\s|$)|[-+*](?:\s|$)|>|```|~~~|=+\s*$|-+\s*$)/.test(line);
}

const QUOTING_TAG = /<(blockquote|pre|textarea|script|style|code|q)(?=[\s>]|$)/i;

/** Pure: the tag-significant text of one line — complete HTML comments removed and quoted attribute
 *  values blanked, so tag text inside a comment or attribute (`title="</blockquote>"`) never moves a
 *  quotation depth. `opensComment` reports a `<!--` left unclosed on the line (its tail is dropped).
 *  The ONE HTML-token filter every depth counter and quoting-tag test shares (Copilot review of #1217). */
function scrubHtml(text: string, inComment = false): { text: string; opensComment: boolean } {
  let rest = text;
  let out = "";
  if (inComment) {
    const end = rest.indexOf("-->");
    if (end < 0) return { text: "", opensComment: true };
    rest = rest.slice(end + 3);
  }
  for (;;) {
    const at = rest.indexOf("<!--");
    if (at < 0) {
      out += rest;
      break;
    }
    out += rest.slice(0, at);
    const end = rest.indexOf("-->", at + 4);
    if (end < 0) return { text: blankAttrs(out), opensComment: true };
    rest = rest.slice(end + 3);
  }
  return { text: blankAttrs(out), opensComment: false };
}

const blankAttrs = (text: string): string =>
  text.replace(/<\/?[A-Za-z][^\s/>]*(?:\s+[^\s"'=<>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g, (tag) =>
    tag.replace(/"[^"]*"|'[^']*'/g, '""'),
  );

/** Pure: the lines of a Markdown `body` that are prose — fenced blocks (``` / ~~~) and indented code
 *  lines (4+ spaces or a tab) are examples, never markers. The ONE fence rule every line-start marker
 *  reader shares (agent attribution, assessment acceptance), so an illustrated marker never counts. */
export function markdownProseLines(body: string): string[] {
  return markdownProseLinesAt(body).map((p) => p.text);
}

/** Pure: `markdownProseLines` with each prose line's SOURCE line index (`body.split(/\r?\n/)`), so a
 *  caller can group prose by its original position even when a line was transformed (the tail after a
 *  multiline HTML tag closes). The ONE implementation; `markdownProseLines` derives from it. */
export function markdownProseLinesAt(body: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  let fence: string | null = null;
  // An open raw-HTML quoting/preformatted block (`<blockquote>`, `<pre>`, …): its content renders as a
  // quote/example, so every line up to its closing tag is skipped (fail closed — Copilot review of #1217).
  // Nesting-aware: the block ends only when the OUTERMOST tag closes (nested `<blockquote>`s).
  let htmlTag: string | null = null;
  let htmlDepth = 0;
  const tagDelta = (tag: string, raw: string): number => {
    const text = scrubHtml(raw).text;
    return (
      (text.match(new RegExp(`<${tag}(?=[\\s>]|$)`, "gi")) ?? []).length -
      (text.match(new RegExp(`</${tag}\\s*>`, "gi")) ?? []).length
    );
  };
  // True while inside a Markdown blockquote paragraph: a `>` line, then its LAZY continuation lines
  // (non-blank lines with no `>`) until a blank line — CommonMark renders those as quoted text too.
  let inQuote = false;
  // A raw-HTML block of CommonMark type 6 (a line opening with a known block tag, e.g. `<div>`): it
  // runs to the next blank line, and its content may wrap a quote (`<div><blockquote>`), so every
  // line of it is skipped — fail closed (Copilot review of #1217).
  let inHtmlBlock = false;
  // Whether that HTML block has opened a quoting/preformatted element: only then are its lines examples.
  let htmlQuoting = false;
  // An open inline-code span (its backtick run) carried across lines of one paragraph: a line that
  // starts inside a multiline `code span` is an example, never a marker (Copilot review of #1217).
  let tickOpen: string | null = null;
  // Outside a code span a backslash escapes the next character (an escaped backtick opens nothing);
  // inside a span backslashes are literal (CommonMark) — Copilot review of #1217.
  const lines = body.split(/\r?\n/);
  let idx = -1;
  const closes = (n: number, restOfLine: string): boolean => {
    const para = [restOfLine];
    for (let k = idx + 1; k < lines.length && lines[k].trim() !== ""; k++) para.push(lines[k]);
    return new RegExp(`(?<!\`)\`{${n}}(?!\`)`).test(para.join("\n"));
  };
  // An HTML tag left open across lines (`<div title="` … `">`): its attribute text is never prose —
  // lines are skipped until the tag closes, honouring quoted attribute values (Copilot review of #1217).
  let tagOpen = false;
  let tagQuote: string | null = null;
  const scanTag = (text: string, from: number): number => {
    let i = from;
    for (; i < text.length; i++) {
      const c = text[i];
      if (tagQuote !== null) {
        if (c === tagQuote) tagQuote = null;
      } else if (c === '"' || c === "'") tagQuote = c;
      else if (c === ">") {
        tagOpen = false;
        return i + 1;
      }
    }
    return i;
  };
  const opensTag = (text: string): void => {
    const re = /<[A-Za-z][^\s/>]*/g;
    let pos = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (m.index < pos) continue;
      tagOpen = true;
      tagQuote = null;
      pos = scanTag(text, m.index + m[0].length);
      re.lastIndex = pos;
      if (tagOpen) {
        // CommonMark only parses raw HTML for a COMPLETE tag: a `<b` never closed within its
        // paragraph (`if a<b then`) is literal prose — don't hide the following lines (adversarial review).
        const para: string[] = [];
        for (let k = idx + 1; k < lines.length && lines[k].trim() !== ""; k++) para.push(lines[k]);
        const q = tagQuote;
        scanTag(para.join("\n"), 0);
        const completes = !tagOpen;
        tagOpen = completes;
        tagQuote = q;
        if (!completes) {
          tagOpen = false;
          tagQuote = null;
          continue;
        }
        return;
      }
    }
  };
  const scanTicks = (text: string): void => {
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\" && tickOpen === null) {
        i += 2;
        continue;
      }
      if (c !== "`") {
        i++;
        continue;
      }
      let j = i;
      while (j < text.length && text[j] === "`") j++;
      const run = text.slice(i, j);
      if (tickOpen === null) {
        // An unmatched backtick run is literal (CommonMark): only open a span when a closing run of
        // the same length follows within the paragraph (Copilot review of #1217).
        if (closes(run.length, text.slice(j))) tickOpen = run;
      } else if (run.length === tickOpen.length) tickOpen = null;
      i = j;
    }
  };
  // Open quoting/preformatted elements inside a type-6 HTML block: their content stays an example
  // across blank lines, independent of the HTML block's blank-line end (Copilot review of #1217).
  let quoteDepth = 0;
  // An open multiline HTML comment (`<!--` with no `-->` on its line): hidden content, never prose —
  // its lines are skipped up to the closing `-->` (Copilot review of #1217). A single-line comment
  // (e.g. the `<!-- nano-agent -->` attribution) stays a prose line.
  let inHtmlComment = false;
  const quoteDelta = (raw: string): number => {
    const text = scrubHtml(raw).text;
    return (
      (text.match(/<(blockquote|pre|textarea|script|style|code|q)(?=[\s>]|$)/gi) ?? []).length -
      (text.match(/<\/(blockquote|pre|textarea|script|style|code|q)\s*>/gi) ?? []).length
    );
  };
  for (let l of lines) {
    idx++;
    if (tagOpen) {
      const end = scanTag(l, 0);
      if (tagOpen) continue;
      // The text after the tag's closing `>` is ordinary prose on that line (adversarial review).
      const rest = l.slice(end);
      if (rest.trim() === "") continue;
      out.push({ index: idx, text: rest });
      scanTicks(rest);
      if (tickOpen === null) opensTag(rest.replace(/(`+)[\s\S]*?\1/g, ""));
      continue;
    }
    if (inHtmlComment) {
      const end = l.indexOf("-->");
      if (end < 0) continue;
      inHtmlComment = false;
      // Inside an HTML/quoting block the comment's tail is still that block's text (its tags count);
      // in plain prose the closing line stays hidden (fail closed).
      if (!inHtmlBlock && htmlTag === null) continue;
      l = l.slice(end + 3);
    }
    if (inHtmlBlock) {
      // A comment opened inside an HTML block hides the following lines too (Copilot review of #1217).
      const opens = scrubHtml(l).opensComment;
      if (quoteDepth > 0) {
        quoteDepth = Math.max(0, quoteDepth + quoteDelta(l));
        inHtmlComment = opens;
        continue;
      }
      if (l.trim() === "") {
        inHtmlBlock = false;
        htmlQuoting = false;
        out.push({ index: idx, text: l });
        continue;
      }
      if (QUOTING_TAG.test(scrubHtml(l).text)) htmlQuoting = true;
      quoteDepth = Math.max(0, quoteDepth + quoteDelta(l));
      inHtmlComment = opens;
      if (!htmlQuoting && !opens) out.push({ index: idx, text: l });
      continue;
    }
    if (htmlTag !== null) {
      htmlDepth += tagDelta(htmlTag, l);
      if (htmlDepth <= 0) htmlTag = null;
      inHtmlComment = scrubHtml(l).opensComment;
      continue;
    }
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    // CommonMark: a backtick fence's info string may not contain a backtick — "```x``` …" is an
    // inline code span, not a fence opener (Copilot review of #1173).
    const open = m && !(m[1][0] === "`" && m[2].includes("`")) ? m : null;
    if (fence !== null) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && l.trim() === open[1]) fence = null;
      continue;
    }
    if (open) {
      fence = open[1];
      inQuote = false;
      continue;
    }
    if (l.trim() === "") {
      inQuote = false;
      tickOpen = null;
      out.push({ index: idx, text: l });
      continue;
    }
    if (/^ {0,3}>/.test(l)) {
      inQuote = true;
      continue;
    }
    // A lazy continuation only exists when the line could NOT start a new block: an HTML block/comment,
    // heading, thematic break or list item interrupts the quoted paragraph and renders outside it.
    // Per CommonMark only some lines may interrupt a paragraph: a NON-EMPTY bullet item, an ordered
    // item starting at 1, and HTML blocks of types 1-6 (comments, `<?`/`<!`, known block tags) — an
    // inline tag like `<em>` or `2. x` stays lazily quoted (Copilot review of #1217).
    if (inQuote && !PARAGRAPH_INTERRUPT.test(l)) continue;
    inQuote = false;
    const comment = /^ {0,3}<!--/.exec(l);
    if (comment && !l.slice(comment[0].length).includes("-->")) {
      inHtmlComment = true;
      tickOpen = null;
      continue;
    }
    const html = /^ {0,3}<(blockquote|pre|textarea|script|style|code|q)(?=[\s>]|$)/i.exec(l);
    if (html) {
      const depth = tagDelta(html[1], l);
      if (depth > 0) {
        htmlTag = html[1];
        htmlDepth = depth;
      }
      inHtmlComment = scrubHtml(l).opensComment;
      continue;
    }
    if (new RegExp(`^ {0,3}</?(${HTML_BLOCK_TAGS})(?=[\\s/>]|$)`, "i").test(l)) {
      inHtmlBlock = true;
      htmlQuoting = QUOTING_TAG.test(scrubHtml(l).text);
      quoteDepth = Math.max(0, quoteDelta(l));
      tickOpen = null;
      inHtmlComment = scrubHtml(l).opensComment;
      if (!htmlQuoting && !inHtmlComment) out.push({ index: idx, text: l });
      continue;
    }
    if (/^( {4}|\t)/.test(l)) continue;
    const insideCode = tickOpen !== null;
    scanTicks(l);
    if (insideCode) continue;
    out.push({ index: idx, text: l });
    // An HTML comment opened mid-line (outside a code span) hides the following lines too — not
    // only one opened at line start (adversarial review of #1217).
    if (tickOpen === null) {
      const visible = l.replace(/(`+)[\s\S]*?\1/g, "");
      const at = visible.lastIndexOf("<!--");
      if (at >= 0 && !visible.slice(at + 4).includes("-->")) inHtmlComment = true;
      else opensTag(visible);
    }
  }
  return out;
}

/** A comment the run itself (or its host) wrote: the claim, the PR-link announcement, or an ack reply.
 *  The agent posts under the operator's own credentials, so authorship cannot tell these apart — the
 *  content markers do. */
export function isRunOwnComment(body: string): boolean {
  return (
    body.trimStart().startsWith(CLAIM_COMMENT_PREFIX) ||
    body.includes(ISSUE_PR_LINK_MARKER_PREFIX) ||
    body.includes(SCOPE_DECISION_NOTE_MARKER) ||
    body.includes(AUTO_ACCEPT_NOTE_MARKER) ||
    hasAgentAttributionLine(body) ||
    ackLines(body).length > 0 ||
    // A Copilot-advisory ack thread root (`<verdict>. nano-ack: <path> :: <text>`, app/github.ts).
    /nano-ack:\s*\S+\s+::\s+\S/.test(body)
  );
}

/** The run's start on an issue: the earliest TRUSTED claim comment, else the fallback (the PR's
 *  creation). An untrusted/bot comment carrying the claim prefix is ignored, so an outsider cannot
 *  move the cutoff forward and hide a maintainer's post-start feedback from the brief and the gate. */
export function runStartOnIssue(comments: IssueComment[], fallbackIso: string | null): string | null {
  const claims = comments
    .filter((c) => c.body.trimStart().startsWith(CLAIM_COMMENT_PREFIX) && isTrustedAuthor(c.association, c.login))
    .map((c) => c.createdAt);
  claims.sort();
  return claims[0] ?? fallbackIso;
}

/** Issue numbers the PR CLOSES (`Closes/Fixes/Resolves #N` or `owner/repo#N` in the same repo), from
 *  its title and body. Non-closing refs (`Part of #N`, `Refs #N`) are excluded by construction. */
export function parseClosingIssueNumbers(text: string, repo: string): number[] {
  return issueRefsAfter(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(\S+)/gi, text, repo);
}

/** Issue numbers the PR LINKS as its subject — closing refs PLUS the non-closing `Part of #N` /
 *  `Refs #N` (issue #1108: the "scope reduced by agent decision" note goes on the issue whether the PR
 *  still closes it or was reworded to `Part of`). `Follow-up:`/`Deferred-to:` trackers are excluded. */
export function parseLinkedIssueNumbers(text: string, repo: string): number[] {
  const closing = parseClosingIssueNumbers(text, repo);
  const partOf = issueRefsAfter(/\b(?:part\s+of|refs?)\b:?\s+(\S+)/gi, text, repo);
  return [...new Set([...closing, ...partOf])].sort((a, b) => a - b);
}

/** The follow-up TRACKER keywords (`Deferred-to: #N` / `Tracked-in: #N` / `Follow-up: #N`) — the ONE
 *  vocabulary the feature prompt requires, the scope classifier reads (resources/prompts/scope-classify.md)
 *  and the merge-time harvest parses (issue #1259, app/followUps.ts). */
export const FOLLOW_UP_TRACKER_KEYWORDS = ["Deferred-to", "Tracked-in", "Follow-up"] as const;
// Emphasis may wrap the keyword (`**Follow-up:**`, `_Follow-up_:`); an underscore inside a word (`my_follow-up`) is no wrapper.
const FOLLOW_UP_TRACKER = `(?<![^\\W_]_{0,3})(?:${FOLLOW_UP_TRACKER_KEYWORDS.map((k) => k.replace("-", "[-\\s]")).join("|")})[*_]{0,3}:[*_]{0,3}`;
const FOLLOW_UP_TRACKER_RE = new RegExp(`${FOLLOW_UP_TRACKER}\\s*(\\S+)`, "gi");
const FOLLOW_UP_LABEL_RE = new RegExp(FOLLOW_UP_TRACKER, "i");

/** An `owner/repo` of plain name characters only (`parseIssue` lets any but a slash through). An owner starts with
 *  a letter or digit, so trimming emphasis off a reference never changes it. */
const REPO_SLUG = /^[a-z\d][\w.-]*\/[\w.-]+$/i;

/** A PR text as plain reference tokens (`markdownRefText`): a link to an issue reads as its destination, keeping
 *  a tracker keyword from its label (`[Follow-up: x](url)`); a link to anything else is no reference.
 *  Emphasis markers stay: deleting one would join its neighbours (`#2*0` into `#20`), so `issueRefOf` trims them
 *  off a whole token instead. A destination is one opaque reference, written as `owner/repo#N`: a URL is only ever
 *  read here, whole, so one left in the text is no link on GitHub and names nothing. Without a scheme a
 *  destination is a path on the page's own site, not a GitHub URL. */
function unwrapMarkdownRefs(markdown: string): string {
  return markdownRefText(markdown, (href, label) => {
    const ref = /^[\t\n\v\f\r ]*https?:/i.test(href) ? parseIssue(href) : null;
    if (!ref || !REPO_SLUG.test(ref.repo)) return null;
    const keyword = label.match(FOLLOW_UP_LABEL_RE);
    return ` ${keyword ? `${keyword[0]} ` : ""}${ref.planKey} `;
  });
}

/** The issue a whole token names (`#N` in `repo`, or `owner/repo#N`), or null. A URL is none: the
 *  text may be split inside it, and `unwrapMarkdownRefs` has already read every linked one. Emphasis markers and
 *  closing punctuation around it are ignored; anything inside it is part of it, so `#2*0` names nothing. */
function issueRefOf(raw: string, repo: string): { repo: string; number: number } | null {
  const token = trimChars(raw, "*_", "*_.,;:!?)");
  if (/^#\d+$/.test(token)) return { repo, number: Number(token.slice(1)) };
  const ref = parseIssue(token);
  return ref && ref.planKey === token && REPO_SLUG.test(ref.repo) ? { repo: ref.repo, number: ref.number } : null;
}

/** Every issue a PR's text links as a deferred follow-up — bare `#N` (this repo), cross-repo
 *  `owner/repo#N` and issue URLs, also as Markdown links or emphasised — through the ONE issue grammar
 *  (`parseIssue`). Several refs may follow one keyword (`Follow-up: #3, #4`). */
export function parseFollowUpRefs(markdown: string, repo: string): Array<{ repo: string; number: number }> {
  const text = unwrapMarkdownRefs(markdown);
  const out = new Map<string, { repo: string; number: number }>();
  for (const m of text.matchAll(FOLLOW_UP_TRACKER_RE)) {
    const rest = text.slice((m.index ?? 0) + m[0].length - m[1].length).split(/\r?\n/)[0];
    for (const raw of rest.split(/\s*,\s*|\s+and\s+/)) {
      // The first word; emphasis markers standing alone (around a link's destination) are none.
      const ref = issueRefOf(raw.split(/\s+/).find((w) => trimChars(w, "*_", "") !== "") ?? "", repo);
      if (!ref) break;
      out.set(`${ref.repo.toLowerCase()}#${ref.number}`, ref);
    }
  }
  return [...out.values()];
}

/** EVERY issue a text mentions, whatever the wording around it (`#N`, `owner/repo#N`, issue URLs, a Markdown
 *  link's destination but never its label), as lower-cased `owner/repo#N` keys. A bare `#N` is in `repo`. Issue #2111: the evidence
 *  that a follow-up an agent names is really declared by a PR, not invented. */
export function parseIssueMentions(text: string, repo: string): Set<string> {
  const out = new Set(parseFollowUpRefs(text, repo).map((r) => `${r.repo}#${r.number}`.toLowerCase()));
  for (const raw of unwrapMarkdownRefs(text).split(/[\s()[\]<>,;"'`|]+/)) {
    const ref = issueRefOf(raw, repo);
    if (ref) out.add(`${ref.repo}#${ref.number}`.toLowerCase());
  }
  return out;
}

/** The issue numbers named by the single reference token after each `keywordRe` match (capture 1). */
function issueRefsAfter(keywordRe: RegExp, text: string, repo: string): number[] {
  // The keyword is followed by one reference token; a bare `#N` is this repo, and a qualified
  // `owner/repo#N` is or an `/issues/` URL is resolved through the ONE issue grammar (`parseIssue`) — no second shape regex.
  const out = new Set<number>();
  for (const m of text.matchAll(keywordRe)) {
    const token = m[1].replace(/[.,;:)]+$/, "");
    if (/^#\d+$/.test(token)) out.add(Number(token.slice(1)));
    else {
      // `owner/repo#N` AND `https://github.com/owner/repo/issues/N` — the ONE issue grammar.
      const ref = parseIssue(token);
      if (ref && ref.repo.toLowerCase() === repo.toLowerCase()) out.add(ref.number);
    }
  }
  return [...out];
}

/** A review thread as the feedback derivation needs it (root author + resolution). */
export interface FeedbackThread {
  isResolved: boolean;
  path: string | null;
  bodies: string[];
  rootLogin?: string | null;
  rootAssociation?: string | null;
  /** True when the read could NOT see every comment (GraphQL `comments(first:100)` reported
   * `hasNextPage`). An omitted reply may be human pushback, so exemptions fail CLOSED on it. */
  commentsTruncated?: boolean;
}

/** An UNRESOLVED review thread rooted by a trusted human (not a bot such as Copilot) — operator
 *  feedback, acknowledged by resolving it. Shared by the derivation and the gate's thread split. */
export function isOperatorThread(t: FeedbackThread): boolean {
  return !t.isResolved && isTrustedAuthor(t.rootAssociation, t.rootLogin) && !isRunOwnComment(t.bodies[0] ?? "");
}

/** An UNRESOLVED review thread the run itself rooted (trusted author + a dedicated agent-attribution
 *  marker line). It is neither operator feedback nor a reviewer finding, so the converge gate must
 *  not count it as substantive. `nano-ack:` roots are excluded: they keep their own ack-only route. */
export function isAgentAttributedThread(t: FeedbackThread): boolean {
  // EVERY body must be run-own: a human (operator/reviewer) reply inside an agent-rooted thread is
  // pushback that must still block, so one non-attributed body keeps the thread substantive.
  return (
    !t.isResolved &&
    // Fail CLOSED on a partial comment read: an omitted later reply could be human pushback.
    t.commentsTruncated !== true &&
    t.bodies.length > 0 &&
    isTrustedAuthor(t.rootAssociation, t.rootLogin) &&
    t.bodies.every((b) => hasAgentAttributionLine(b)) &&
    !isAckThread({ isResolved: t.isResolved, path: t.path, bodies: t.bodies })
  );
}

/** A submitted PR review (`GET /pulls/{n}/reviews`) as the feedback derivation needs it. */
export interface FeedbackReview {
  id: number;
  login: string;
  association: string;
  /** `COMMENTED`, `CHANGES_REQUESTED`, `APPROVED`, `DISMISSED`, `PENDING`. */
  state: string;
  body: string;
  submittedAt: string;
  url: string | null;
}

/** Narrow a raw GitHub review payload to a {@link FeedbackReview}. */
export function toFeedbackReview(r: unknown): FeedbackReview {
  const o: Record<string, unknown> = r !== null && typeof r === "object" ? { ...r } : {};
  const user: Record<string, unknown> = o.user !== null && typeof o.user === "object" ? { ...o.user } : {};
  return {
    id: typeof o.id === "number" ? o.id : 0,
    login: typeof user.login === "string" ? user.login : "",
    association: typeof o.author_association === "string" ? o.author_association : "NONE",
    submittedAt: typeof o.submitted_at === "string" ? o.submitted_at : "",
    body: typeof o.body === "string" ? o.body : "",
    state: typeof o.state === "string" ? o.state : "",
    url: typeof o.html_url === "string" ? o.html_url : null,
  };
}

const FEEDBACK_REVIEW_STATES = new Set(["COMMENTED", "CHANGES_REQUESTED"]);

export interface OperatorFeedbackItem {
  /** `issue#N` / `pr` comment, a review `thread`, or a submitted `review` body. */
  source: "issue" | "pr" | "thread" | "review";
  /** Comment / review id (0 for a thread — a thread is acknowledged by resolving it). */
  id: number;
  login: string;
  body: string;
  /** Human locator for block reasons / the brief. */
  label: string;
}

export interface OperatorFeedbackInput {
  repo: string;
  /** Comments per closing issue, with that issue's run start (comments at/before it are excluded). */
  issues: { number: number; comments: IssueComment[]; since: string | null }[];
  /** The PR's conversation comments (all post-date the run). */
  prComments: IssueComment[];
  /** The PR's review threads. */
  threads: FeedbackThread[];
  /** The PR's submitted reviews (issue #1039); bodies by trusted humans are feedback. */
  reviews?: FeedbackReview[];
  /** Run start for reviews (reviews at/before it are excluded); `null` = no cutoff. */
  reviewsSince?: string | null;
}

/** A line-start human-assessment acceptance marker (`nano-assessment: accept <sha>`, issue #1037).
 * The ONE pattern both the assessment reader (app/humanAssessment.ts) and the feedback derivation use. */
export const ASSESSMENT_ACCEPT_LINE_RE = /^nano-assessment:[ \t]+accept[ \t]+([0-9a-f]{7,64})\b/i;

/** A line-start `nano-assessment: accept` marker line with nothing but an optional sha after it (e.g.
 *  a bare `nano-assessment: accept`) — an instruction to the assessment gate, never agent feedback
 *  (#1156). ONLY the `accept` verb is consumed: any other verb (`reject`, `hold`, …) or a bare
 *  `nano-assessment:` is a human instruction the gate does not honour, so it stays operator feedback. */
const ASSESSMENT_MARKER_ONLY_LINE_RE = /^nano-assessment:[ \t]+accept(?:[ \t]+[0-9a-f]{7,64})?[ \t]*[.]?[ \t]*$/i;

/** Pure: a comment body with its consumed assessment-acceptance marker lines removed. Any OTHER
 * instruction in the same comment — including text after the marker on the same line — is preserved and still counts as operator feedback. */
export function stripAssessmentMarkers(body: string): string {
  return body
    .split(/\r?\n/)
    .flatMap((line) => {
      if (ASSESSMENT_MARKER_ONLY_LINE_RE.test(line.trim())) return [];
      if (!ASSESSMENT_ACCEPT_LINE_RE.test(line)) return [line];
      const rest = line.replace(ASSESSMENT_ACCEPT_LINE_RE, "").replace(/^[ \t]*[;,:.-]?[ \t]*/, "");
      return rest.trim() === "" ? [] : [rest];
    })
    .join("\n")
    .trim();
}

/** The ONE derivation of outstanding operator feedback. Returns every UNACKNOWLEDGED trusted item:
 *  issue/PR comments lacking a `nano-ack: issuecomment-<id>` marker, and UNRESOLVED review threads
 *  rooted by a trusted human. Pure. */
export function deriveOperatorFeedback(input: OperatorFeedbackInput): OperatorFeedbackItem[] {
  // Acks count ONLY from trusted human issue/PR comments: an untrusted commenter must not be able to
  // forge `nano-ack: issuecomment-<id>` and clear a maintainer's feedback. Review-thread replies carry
  // no per-reply authorship here, so they are not an ack source (a thread is acked by resolving it).
  const ackBodies = [...input.prComments, ...input.issues.flatMap((i) => i.comments)]
    .filter((c) => isTrustedAuthor(c.association, c.login))
    .map((c) => c.body);
  // A trusted review body is an ack source too: the agent may post under the operator's identity.
  const trustedReviews = (input.reviews ?? []).filter((r) => isTrustedAuthor(r.association, r.login));
  // Only SUBMITTED reviews ack: GitHub returns the caller's own PENDING draft, which may be discarded.
  const submittedReviews = trustedReviews.filter((r) => r.state.toUpperCase() !== "PENDING" && r.submittedAt !== "");
  // ONE ack-source list feeds BOTH parsers (separate id namespaces), so a submitted review can ack
  // a comment exactly as a comment can ack a review.
  const ackSources = [...ackBodies, ...submittedReviews.map((r) => r.body)];
  const acked = parseFeedbackAcks(ackSources);
  const ackedReviews = parseReviewAcks(ackSources);
  const items: OperatorFeedbackItem[] = [];
  const consider = (c: IssueComment, source: "issue" | "pr", label: string) => {
    if (!isTrustedAuthor(c.association, c.login)) return;
    if (isRunOwnComment(c.body)) return;
    if (acked.has(c.id)) return;
    // An assessment-acceptance marker is consumed by the assessment gate, not feedback for an agent.
    const body = stripAssessmentMarkers(c.body ?? "");
    if (body === "") return;
    items.push({ source, id: c.id, login: c.login, body, label });
  };
  for (const issue of input.issues) {
    for (const c of issue.comments) {
      if (issue.since !== null && !(c.createdAt > issue.since)) continue;
      consider(c, "issue", `${input.repo}#${issue.number} issuecomment-${c.id} by @${c.login}`);
    }
  }
  for (const c of input.prComments) consider(c, "pr", `PR issuecomment-${c.id} by @${c.login}`);
  for (const t of input.threads) {
    if (!isOperatorThread(t)) continue;
    items.push({
      source: "thread",
      id: 0,
      login: String(t.rootLogin),
      body: t.bodies[0] ?? "",
      label: `review thread on ${t.path ?? "the PR"} by @${t.rootLogin}`,
    });
  }
  const since = input.reviewsSince ?? null;
  for (const r of trustedReviews) {
    if (!FEEDBACK_REVIEW_STATES.has(r.state.toUpperCase())) continue;
    if (r.body.trim() === "") continue;
    if (since !== null && !(r.submittedAt > since)) continue;
    if (isRunOwnComment(r.body)) continue;
    if (ackedReviews.has(r.id)) continue;
    items.push({
      source: "review",
      id: r.id,
      login: r.login,
      body: r.body,
      label: `PR review-${r.id} by @${r.login}${r.url ? ` (${r.url})` : ""}`,
    });
  }
  return items;
}

/** The ack instruction for one item (the ONE place mapping a source to its ack form). */
function ackInstruction(it: OperatorFeedbackItem): string {
  if (it.source === "thread") return "resolve the thread";
  return `\`${it.source === "review" ? reviewAckMarker(it.id) : feedbackAckMarker(it.id)}\``;
}

const BRIEF_BODY_MAX = 2000;

/** The prompt section injected into the review-round agent for outstanding operator feedback. Empty
 *  string when there is none. */
export function renderOperatorFeedbackBrief(items: OperatorFeedbackItem[]): string {
  if (items.length === 0) return "";
  const lines = [
    "",
    "",
    "---",
    "",
    "## Operator feedback to address",
    "",
    "A trusted maintainer posted the feedback below after this run started. It is review feedback:",
    "change the code to address it, or reply explaining why not. Convergence is BLOCKED until each item",
    "is acknowledged:",
    "",
    "- an issue / PR comment: reply (on the same issue or on this PR) with a line STARTING with its marker",
    "  `nano-ack: issuecomment-<id>` (shown below), stating what you did;",
    "- a PR review body (a submitted review's summary): reply in a PR conversation comment with a line",
    "  STARTING with `nano-ack: review-<id>` (shown below), stating what you did;",
    "- a review thread: address it, reply, and RESOLVE the thread.",
    "",
  ];
  for (const it of items) {
    const body = it.body.length > BRIEF_BODY_MAX ? `${it.body.slice(0, BRIEF_BODY_MAX)}…` : it.body;
    lines.push(`### ${it.label} — ack: ${ackInstruction(it)}`, "", body.split("\n").map((l) => `> ${l}`).join("\n"), "");
  }
  return lines.join("\n");
}

/** The ONE list of points at which a running implementation agent re-reads post-start issue comments
 *  (issue #986), so a course correction lands before the PR exists. `resources/prompts/feature.md`
 *  renders exactly these ids, in this order (guarded by app/operatorFeedback.test.ts). */
export const IMPLEMENT_FEEDBACK_CHECKPOINTS = ["after-planning", "before-first-push", "before-pr-open"] as const;
