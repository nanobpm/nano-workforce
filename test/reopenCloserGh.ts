// Issue #1346: `reopenPullRequestWithRetry` reads the PR's last closer before reopening. Test `gh`
// doubles wrap their reopen script with this, so the closer read sees nwf's own close.
export const NWF_LOGIN = "nwf-operator";

/** Answers the closer-read `gh api` calls (viewer + issue events, last `closed` by `closer`), and
 * delegates every other call to `rest`. */
export function withCloser(rest: (args: string[]) => Promise<string>, closer: string = NWF_LOGIN): (args: string[]) => Promise<string> {
  return async (args) => {
    if (args[0] === "api" && args[1] === "graphql") return NWF_LOGIN;
    if (args[0] === "api" && args[1] === "user") return NWF_LOGIN;
    if (args[0] === "api" && /\/issues\/\d+\/events/.test(args[1] ?? "")) {
      return JSON.stringify([[{ event: "closed", actor: { login: closer }, created_at: new Date().toISOString() }]]);
    }
    return await rest(args);
  };
}
