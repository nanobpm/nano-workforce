// The Markdown a body is written in, reduced to the plain text an issue-reference scan may read
// (issue #2111). The one rule: a link is its DESTINATION. Its label, title or alt text may name another
// issue, so none of them ever counts. A real GFM lexer decides what is a link, never a regex.
import { type MarkedOptions, marked, type Token, type Tokens } from "marked";

export type MdToken = Token;
export type Links = ReturnType<typeof marked.lexer>["links"];
/** Only the newlines of `s` (dropped source keeps its line boundaries). */
export const nl = (s: string): string => s.replace(/[^\n]/g, "");
/** A token's child tokens, when its kind has any. */
export const kids = (t: MdToken): MdToken[] | undefined => ("tokens" in t && Array.isArray(t.tokens) ? t.tokens : undefined);

/** `s` without the characters of `start` at its front and of `end` at its back (a loop: `/[*_]+$/` is quadratic). */
export function trimChars(s: string, start: string, end: string): string {
  let from = 0;
  let to = s.length;
  while (from < to && start.includes(s[from])) from++;
  while (to > from && end.includes(s[to - 1])) to--;
  return s.slice(from, to);
}

/** Lex `raw` as inline Markdown, with the document's reference definitions. */
export function relexInline(raw: string, links: Links, options: MarkedOptions = { gfm: true }): MdToken[] {
  const lexer = new marked.Lexer(options);
  Object.assign(lexer.tokens.links, links);
  return lexer.inlineTokens(raw);
}

/** Where a link token points. An explicit destination is taken as written. A bare URL (its source is its whole
 *  text) ends before trailing emphasis and punctuation, as GFM has it: the lexer leaves those in. */
function linkDest(t: MdToken): string {
  const href = t.type === "link" ? (t.href ?? "") : "";
  return t.type === "link" && t.raw === t.text ? trimChars(href, "", "?!.,:*_~'\"") : href;
}

/** Stands in for dropped text. It is no reference, so it also ends a tracker line's reference list. */
const DROPPED = " (link) ";

/** Scan the HTML tag `src` opens with, the way a browser does: an attribute's value is opaque, so nothing quoted
 *  in it can pass for another attribute, and the first `href` wins. `end` is past its `>` (the end of `src` when
 *  the tag never closes, which hides the rest). Null when `src` does not open with a tag. Only HTML's own ASCII
 *  whitespace separates: to `\s` a no-break space would too, and turn part of a name into an `href`. */
function scanTag(src: string): { name: string; href: string | null; end: number; closed: boolean } | null {
  const open = /^<(\/?[a-z][^\t\n\f\r />]*)/i.exec(src);
  if (!open) return null;
  const attribute = /[\t\n\f\r /]*(=?[^\t\n\f\r />=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\t\n\f\r >]*)))?/y;
  let href: string | null = null;
  let end = open[0].length;
  while (end < src.length && src[end] !== ">") {
    attribute.lastIndex = end;
    const m = attribute.exec(src);
    if (!m || attribute.lastIndex === end) break;
    if (href === null && m[1].toLowerCase() === "href") href = m[2] ?? m[3] ?? m[4] ?? "";
    end = attribute.lastIndex;
  }
  return { name: open[1].toLowerCase(), href, end: Math.min(end + 1, src.length), closed: src[end] === ">" };
}

/** Leaves `*` and `_` as plain text: emphasis says nothing about a reference, and matching unbalanced
 *  delimiters takes the lexer over a minute on a 64 KB body. */
class NoEmphasisTokenizer extends marked.Tokenizer {
  override emStrong(): undefined {
    return undefined;
  }
}

const UNCLOSED_COMMENT = /^<!--(?!-?>|[\s\S]*?-->)/;

/** For a raw HTML block, which reaches the browser as written: a tag Markdown finds malformed (no space between
 *  attributes, never closed) is still a tag there, not text, and so is a comment that never closes. */
class HtmlBlockTokenizer extends NoEmphasisTokenizer {
  override tag(src: string): Tokens.Tag | undefined {
    const tag = super.tag(src);
    const end = tag ? undefined : UNCLOSED_COMMENT.test(src) ? src.length : scanTag(src)?.end;
    if (end === undefined) return tag;
    const raw = src.slice(0, end);
    return { type: "html", raw, text: raw, block: false, inLink: this.lexer.state.inLink, inRawBlock: this.lexer.state.inRawBlock };
  }
}

/** The HTML tags that strike text out, as `~~` does. */
const STRIKE_TAGS: ReadonlySet<string> = new Set(["del", "s", "strike"]);

/** The rendered text, written in document order. Markdown ends a block at a blank line but HTML does not, so an
 *  open `<a href>` lives here, not in a block: all that follows is its label until `</a>`, the next `<a href>`
 *  or the end of the document. So does an open HTML strike-out, which only its own closing tag ends. */
class RefText {
  private readonly out: string[] = [];
  private readonly link: (dest: string, label: string) => string;
  private anchor: { href: string; label: string[]; slot: number } | null = null;
  /** Inside a `~~` run. */
  private struck = false;
  /** How many HTML strike-outs are open, per tag name (no entry when none is). */
  private readonly strikes = new Map<string, number>();
  private cut = false;

  constructor(link: (dest: string, label: string) => string) {
    this.link = link;
  }

  /** Write `text`, the rendering of the source `raw`. */
  emit(text: string, raw = text): void {
    if (this.struck || this.cut) return;
    if (this.strikes.size > 0) {
      this.out.push(nl(raw));
      return;
    }
    this.anchor?.label.push(raw);
    this.out.push(this.anchor ? nl(raw) : text);
  }

  openAnchor(href: string): void {
    this.closeAnchor();
    if (this.cut) return;
    // A struck-out link is no reference, but its label still runs on past the strike-out.
    this.anchor = { href: this.struck || this.strikes.size > 0 ? "" : href, label: [], slot: this.out.length };
    this.out.push("");
  }

  closeAnchor(): void {
    if (this.anchor && !this.cut) this.settle();
  }

  /** Write nothing of what `walk` emits; the anchors it opens or closes still do. */
  strike(walk: () => void): void {
    this.struck = true;
    walk();
    this.struck = false;
  }

  /** Open or close the HTML strike-out that the tag `name` stands for; any other tag, or a stray closing one, is ignored. */
  strikeTag(name: string): void {
    const closes = name.startsWith("/");
    const tag = closes ? name.slice(1) : name;
    if (!STRIKE_TAGS.has(tag)) return;
    const open = (this.strikes.get(tag) ?? 0) + (closes ? -1 : 1);
    if (open > 0) this.strikes.set(tag, open);
    else this.strikes.delete(tag);
  }

  /** An unclosed tag or comment: the browser reads on inside it, so nothing after it is known to be text. */
  cutOff(): void {
    this.cut = true;
  }

  finish(): string {
    this.settle();
    return this.out.join("");
  }

  private settle(): void {
    if (this.anchor) this.out[this.anchor.slot] = this.link(this.anchor.href, this.anchor.label.join(""));
    this.anchor = null;
  }
}

/** A URL as GitHub reads it: only ASCII whitespace or `<` ends it. To the lexer a no-break space and the like end
 *  it too, which would read `issues/20<U+00A0>/../21` as issue 20. */
const URL_RUN = /(?:https?:\/\/|www\.)[^\t\n\v\f\r <]*/gi;
/** Stands in for such a space (a private-use character: no URL or reference holds one). Overriding the
 *  tokenizer's `url()` would do the same but turns off the lexer's linear path. */
const URL_SPACE = "\ue000";
const maskUrlSpaces = (s: string): string => s.replaceAll(URL_SPACE, "\ue001").replace(URL_RUN, (url) => url.replace(/\s/g, URL_SPACE));
/** Undo it, in a destination before it is judged and in the rendered text. */
const unmaskUrlSpaces = (s: string): string => s.replaceAll(URL_SPACE, "\u00a0");

/** Render `markdown` for a reference scan. `linkText` turns a link's destination and label into text. HTML tags
 *  go; images and struck-out text become a placeholder; code and comments stay, with the links quoted in
 *  them reduced by the same rule. Emphasis markers outside links stay as written. */
export function markdownRefText(markdown: string, linkText: (dest: string, label: string) => string | null): string {
  const root = marked.lexer(maskUrlSpaces(markdown), { gfm: true, tokenizer: new NoEmphasisTokenizer() });
  const relex = (raw: string, tokenizer = new NoEmphasisTokenizer()): MdToken[] => relexInline(raw, root.links, { gfm: true, tokenizer });
  const link = (dest: string, label: string): string => linkText(unmaskUrlSpaces(dest), unmaskUrlSpaces(label)) ?? DROPPED;
  /** Code or a comment: its tags are text on the page, so its anchors end with it. */
  const quoted = (raw: string): string => {
    const text = new RefText(link);
    inline(relex(raw), text);
    return text.finish();
  };

  /** A link's label is not written, but a strike-out it opens or closes still runs on past the link. */
  const labelStrikes = (tokens: readonly MdToken[], out: RefText): void => {
    for (const t of tokens) {
      const tag = t.type === "html" ? scanTag(t.raw) : null;
      if (tag) out.strikeTag(tag.name);
      else if (t.type !== "image") labelStrikes(kids(t) ?? [], out);
    }
  };

  const inline = (tokens: readonly MdToken[], out: RefText): void => {
    for (const t of tokens) {
      const children = kids(t);
      if (t.type === "link") {
        out.emit(`${link(linkDest(t), t.text ?? "")}${nl(t.raw)}`, t.raw);
        labelStrikes(children ?? [], out);
      } else if (t.type === "image") out.emit(`${DROPPED}${nl(t.raw)}`, t.raw);
      else if (t.type === "del") {
        out.emit(`${DROPPED}${nl(t.raw)}`, t.raw);
        out.strike(() => inline(children ?? [], out));
      } else if (t.type === "codespan") out.emit(`\`${quoted(t.text ?? "")}\``, t.raw);
      else if (t.type === "html") {
        const comment = /^<!--([\s\S]*?)-->/.exec(t.raw);
        const tag = scanTag(t.raw);
        if (comment) out.emit(`<!--${quoted(comment[1])}-->`, t.raw);
        else if (tag ? !tag.closed : UNCLOSED_COMMENT.test(t.raw)) out.cutOff();
        else if (tag?.name === "a" && tag.href !== null) out.openAnchor(tag.href);
        else {
          if (tag?.name === "/a") out.closeAnchor();
          out.emit(`${tag && STRIKE_TAGS.has(tag.name) ? DROPPED : " "}${nl(t.raw)}`, t.raw);
          if (tag) out.strikeTag(tag.name);
        }
      } else if (children) inline(children, out);
      else out.emit(t.raw);
    }
  };

  const block = (tokens: readonly MdToken[], out: RefText): void => {
    for (const t of tokens) {
      if (t.type === "list") for (const item of t.items ?? []) block(kids(item) ?? [], out);
      else if (t.type === "blockquote") block(kids(t) ?? [], out);
      else if (t.type === "table") {
        for (const row of [t.header, ...t.rows]) {
          for (const cell of row) {
            inline(kids(cell) ?? [], out);
            out.emit(" | ");
          }
          out.emit("\n");
        }
      } else if (t.type === "code") out.emit(quoted(t.text ?? ""), t.raw);
      else if (t.type === "html") inline(relex(t.raw, new HtmlBlockTokenizer()), out);
      // A definition is invisible; the links that use it resolve to its destination.
      else if (t.type !== "def" && t.type !== "space") inline(kids(t) ?? [t], out);
      out.emit("\n");
    }
  };

  const text = new RefText(link);
  block(root, text);
  return unmaskUrlSpaces(text.finish());
}
