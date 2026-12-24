/**
 * CI gate for `.github/workflows/pr-title-lint.yml` (issue #363). Validates `PR_TITLE` (or argv[2])
 * against the ONE grammar in `app/prTitle.ts` — the same module the runtime heal derives from, so
 * the CI check and the runtime guard cannot drift. Dependency-free: runs with bare `node`.
 */
import { checkPrTitle, normalizePrTitle } from "../app/prTitle.ts";

const title = process.argv[2] ?? process.env.PR_TITLE ?? "";
const result = checkPrTitle(title);
if (result.ok) {
  console.log(`PR title OK: ${title}`);
} else {
  console.error(`Non-conventional PR title: ${result.reason}`);
  console.error(`Suggested: ${normalizePrTitle(title)}`);
  console.error(
    "The squash-merge title is the release trigger: feat: cuts a minor; fix:/perf:/refactor:/build:/revert:/docs: " +
      "a patch; chore:/ci:/test:/style: are NOT released. Title user-facing work feat:.",
  );
  process.exit(1);
}
