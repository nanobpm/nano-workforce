/**
 * Runtime backstop for the Conventional PR-title grammar (issue #363), applied at the PR observe
 * seam (`submitPr`). A slice agent can author a free-form title (`S5 · port …`); left alone the
 * `Conventional PR title` check goes red and the PR — and any wave waiting on it — sits blocked until
 * a human retitles it. Instead heal it: derive a conventional title from the ONE grammar
 * (`app/prTitle.ts`) and write it back. Best-effort: a failed write is logged, never thrown.
 */
import { updatePrTitle } from "./github.ts";
import { isConventionalPrTitle, normalizePrTitle } from "./prTitle.ts";

export type PrTitleWriter = (repo: string, number: number, title: string, token: string) => Promise<unknown>;

/** Returns the title to record: the healed title when it was rewritten, else the original. */
export async function healPrTitle(
  repo: string,
  number: number,
  title: string | null,
  token: string,
  write: PrTitleWriter = (r, n, t, tok) => updatePrTitle(r, n, t, tok),
): Promise<string | null> {
  if (title == null || title.trim() === "" || isConventionalPrTitle(title)) return title;
  const healed = normalizePrTitle(title);
  try {
    await write(repo, number, healed, token);
    console.warn(`[pr-title] ${repo}#${number} retitled to a Conventional title: "${title}" → "${healed}"`);
    return healed;
  } catch (err) {
    console.warn(`[pr-title] ${repo}#${number} title heal failed (${err}); keeping "${title}"`);
    return title;
  }
}
