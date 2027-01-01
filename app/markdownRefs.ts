// The Markdown a body is written in, reduced to the plain text an issue-reference scan may read
// (issue #2111). The one rule: a link is its DESTINATION. Its label, title or alt text may name another
// issue, so none of them ever counts. A real GFM lexer decides what is a link, never a regex.
import { type MarkedOptions, marked, type Token } from "marked";

export type MdToken = Token;
export type Links = ReturnType<typeof marked.lexer>["links"];
/** Only the newlines of `s` (dropped source keeps its line boundaries). */
export const nl = (s: string): string => s.replace(/[^\n]/g, "");
/** A token's child tokens, when its kind has any. */
export const kids = (t: MdToken): MdToken[] | undefined => ("tokens" in t && Array.isArray(t.tokens) ? t.tokens : undefined);

/** Lex `raw` as inline Markdown, with the document's reference definitions. */
export function relexInline(raw: string, links: Links, options: MarkedOptions = { gfm: true }): MdToken[] {
  const lexer = new marked.Lexer(options);
  Object.assign(lexer.tokens.links, links);
  return lexer.inlineTokens(raw);
}

/** Stands in for dropped text. It is no reference, so it also ends a tracker line's reference list. */
const DROPPED = " (link) ";

/** Leaves `*` and `_` as plain text: emphasis says nothing about a reference, and matching unbalanced
 *  delimiters takes the lexer over a minute on a 64 KB body. */
class NoEmphasisTokenizer extends marked.Tokenizer {
  override emStrong(): undefined {
    return undefined;
  }
}

/** Render `markdown` for a reference scan. `linkText` turns a link's destination and label into text. HTML tags
 *  go; images and struck-out text become a placeholder; code and comments stay, with the links quoted in
 *  them reduced by the same rule. Emphasis markers outside links stay as written. */
export function markdownRefText(markdown: string, linkText: (dest: string, label: string) => string | null): string {
  const options = (): MarkedOptions => ({ gfm: true, tokenizer: new NoEmphasisTokenizer() });
  const root = marked.lexer(markdown, options());
  const relex = (raw: string): MdToken[] => relexInline(raw, root.links, options());
  const link = (dest: string, label: string, raw: string): string => `${linkText(dest, label) ?? DROPPED}${nl(raw)}`;

  const inline = (tokens: readonly MdToken[]): string => {
    let out = "";
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type === "link") out += link(t.href ?? "", t.text ?? "", t.raw);
      else if (t.type === "image" || t.type === "del") out += `${DROPPED}${nl(t.raw)}`;
      else if (t.type === "codespan") out += `\`${inline(relex(t.text ?? ""))}\``;
      else if (t.type === "html") {
        const comment = /^<!--([\s\S]*?)-->/.exec(t.raw);
        const href = /^<a\s(?:[^>]*\s)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(t.raw);
        if (comment) out += `<!--${inline(relex(comment[1]))}-->`;
        else if (href) {
          // An HTML link: everything up to its `</a>` (or the end, when unclosed) is its label.
          const close = tokens.findIndex((c, j) => j > i && c.type === "html" && /^<\/a\s*>/i.test(c.raw));
          const end = close < 0 ? tokens.length : close;
          const label = tokens.slice(i + 1, end).map((c) => c.raw).join("");
          out += link(href[1] ?? href[2] ?? href[3] ?? "", label, label);
          i = end;
        } else out += ` ${nl(t.raw)}`;
      } else out += kids(t) ? inline(kids(t) ?? []) : t.raw;
    }
    return out;
  };

  const block = (tokens: readonly MdToken[]): string =>
    tokens
      .map((t): string => {
        if (t.type === "list") return (t.items ?? []).map((item: MdToken) => block(kids(item) ?? [])).join("\n");
        if (t.type === "blockquote") return block(kids(t) ?? []);
        if (t.type === "table") {
          return [t.header, ...t.rows].map((row: MdToken[]) => row.map((cell) => inline(kids(cell) ?? [])).join(" | ")).join("\n");
        }
        // A definition is invisible; the links that use it resolve to its destination.
        if (t.type === "def" || t.type === "space") return "";
        if (t.type === "code") return inline(relex(t.text ?? ""));
        if (t.type === "html") return inline(relex(t.raw));
        return inline(kids(t) ?? [t]);
      })
      .join("\n");

  return block(root);
}
