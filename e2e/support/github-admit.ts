// Shared hermetic GitHub stub for the ADR-0003 base-branch admission (`admitPlan` +
// the `pr.ensure-base-branch` head task). The e2e suites that drive `startPlanFanout` now
// pass through admission, which reads the default branch, checks the base ref, and creates a
// missing `epic/*` base off default HEAD. There is no network in e2e, so we pin the `token`
// transport (`useGh()` is always false in `token` mode → every call routes through `fetch`,
// never the `gh` subprocess) and intercept `globalThis.fetch` for the three admission
// endpoints. This mirrors `workers/ensure-base-branch/head-task.integration.test.ts`.
//
// The live nightly exercises the real `gh` transport against GitHub; this stub deliberately
// only covers the hermetic `token` path.
import { resetDefaultBranchCache } from "../../app/github.ts";

export interface AdmitGithubState {
  repo: string;
  defaultBranch: string;
  branches: Map<string, string>; // branch → head sha
  creates: { ref: string; sha: string }[];
  resets: string[]; // any PATCH/force-update on an existing ref (must stay empty)
  /** Open PRs keyed by head branch (issue #801): the implement-cell reconcile step lists PRs for a
   *  head via `listPrsForHead`. Empty by default → the pulls listing returns `[]` (no adoptable PR),
   *  so suites that don't opt in keep exactly today's escalate behaviour. */
  openPrs: Map<string, { number: number; base?: string }>;
  /** PRs CREATED via `POST /repos/{repo}/pulls` (issue #967: the feature-run blocked reconcile opens
   *  a draft PR from the pushed branch). Recorded for assertions AND registered into `openPrs` so a
   *  re-run of the reconcile adopts the PR an earlier pass opened (idempotent, never a duplicate). */
  createdPrs: { number: number; head: string; base: string; title: string; body: string; draft: boolean }[];
  /** Compare verdicts keyed by `<base>...<head>` (issue #967: the blocked reconcile's ahead-of-base
   *  check). A missing key 404s → the reconcile treats ahead-ness as UNKNOWN and escalates (never
   *  opens a maybe-empty PR), so a suite that wants delivery must seed it. */
  comparisons: Map<string, { status: string; ahead_by: number; behind_by: number }>;
  /** Issue comments keyed by issue number (issue #907): the record-feature "PR opened" link lists
   *  existing comments (marker dedupe) and POSTs new ones here. Seeded empty. */
  issueComments: Map<number, { body: string }[]>;
  /** The login nwf authenticates as (issue #1349: `GET /user`, the issue-claim "us"). Unset by default →
   *  `/user` 404s, the claim is UNKNOWN and the run continues, so suites that don't opt in are unaffected. */
  viewerLogin?: string;
  /** Issue assignees keyed by issue number (issue #1349: the cross-instance claim). Read via
   *  `GET /repos/{repo}/issues/{n}`, mutated by `POST`/`DELETE …/assignees`. */
  assignees: Map<number, string[]>;
}

/** Build a fresh admit-github state with the default branch pre-seeded with a HEAD sha so an
 *  `epic/*` base can be created off it. */
export function admitGithubState(
  repo = "owner/repo",
  defaultBranch = "main",
): AdmitGithubState {
  return {
    repo,
    defaultBranch,
    branches: new Map([[defaultBranch, "0".repeat(40)]]),
    creates: [],
    resets: [],
    openPrs: new Map(),
    createdPrs: [],
    comparisons: new Map(),
    issueComments: new Map(),
    assignees: new Map(),
  };
}

function admitFetch(state: AdmitGithubState) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

    // GET /repos/{repo} → default branch (fetchDefaultBranch).
    if (method === "GET" && path === `/repos/${state.repo}`) {
      return Promise.resolve(json({ default_branch: state.defaultBranch }));
    }
    // GET /repos/{repo}/git/ref/heads/{branch} → head sha or 404 (branchHeadSha).
    const refPrefix = `/repos/${state.repo}/git/ref/heads/`;
    if (method === "GET" && path.startsWith(refPrefix)) {
      const branch = decodeURIComponent(path.slice(refPrefix.length));
      const sha = state.branches.get(branch);
      if (sha === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(json({ ref: `refs/heads/${branch}`, object: { sha } }));
    }
    // POST /repos/{repo}/git/refs → create a ref (createBranchRef); 422 if it already exists.
    if (method === "POST" && path === `/repos/${state.repo}/git/refs`) {
      // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
      const body = JSON.parse(String(init?.body ?? "{}")) as { ref?: string; sha?: string };
      const ref = String(body.ref ?? "");
      const sha = String(body.sha ?? "");
      const branch = ref.replace(/^refs\/heads\//, "");
      if (state.branches.has(branch)) {
        return Promise.resolve(json({ message: "Reference already exists" }, 422));
      }
      state.creates.push({ ref, sha });
      state.branches.set(branch, sha);
      return Promise.resolve(json({ ref }, 201));
    }
    // A ref force-update (reset) would be a PATCH; the idempotent head task must NEVER issue one.
    if (method === "PATCH" && path.startsWith(`/repos/${state.repo}/git/refs/heads/`)) {
      state.resets.push(decodeURIComponent(path.split("/git/refs/heads/")[1] ?? ""));
      return Promise.resolve(json({ ok: true }));
    }
    // GET /repos/{repo}/pulls?state=…&head=owner:branch → the open PRs for a head branch, as read by
    // `listPrsForHead` (the implement-cell reconcile step, issue #801). Default empty state → `[]`.
    if (method === "GET" && path === `/repos/${state.repo}/pulls`) {
      const head = u.searchParams.get("head") ?? "";
      const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
      const hit = state.openPrs.get(branch);
      if (!hit) return Promise.resolve(json([]));
      return Promise.resolve(
        json([
          {
            number: hit.number,
            html_url: `https://github.com/${state.repo}/pull/${hit.number}`,
            state: "open",
            base: { ref: hit.base ?? state.defaultBranch },
          },
        ]),
      );
    }
    // POST /repos/{repo}/pulls → create a PR (issue #967: the feature-run blocked reconcile opens a
    // DRAFT PR from the pushed branch). Recorded + registered into `openPrs` so a repeated reconcile
    // adopts it instead of duplicating. 422 when the head branch is unknown (GitHub's own refusal).
    if (method === "POST" && path === `/repos/${state.repo}/pulls`) {
      // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
      const body = JSON.parse(String(init?.body ?? "{}")) as { title?: string; head?: string; base?: string; body?: string; draft?: boolean };
      const head = String(body.head ?? "");
      if (!state.branches.has(head)) {
        return Promise.resolve(json({ message: "Validation Failed" }, 422));
      }
      const number = 9000 + state.createdPrs.length + 1;
      const created = {
        number,
        head,
        base: String(body.base ?? state.defaultBranch),
        title: String(body.title ?? ""),
        body: String(body.body ?? ""),
        draft: body.draft === true,
      };
      state.createdPrs.push(created);
      state.openPrs.set(head, { number, base: created.base });
      return Promise.resolve(json({ number, html_url: `https://github.com/${state.repo}/pull/${number}` }, 201));
    }
    // GET /repos/{repo}/compare/{base}...{head} → the ancestry verdict (issue #967: the blocked
    // reconcile's ahead-of-base check, `compareCommits`). A missing key 404s (unknown → escalate).
    const compareMatch = path.match(/^\/repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.(.+)$/);
    if (method === "GET" && compareMatch) {
      const key = `${decodeURIComponent(compareMatch[2])}...${decodeURIComponent(compareMatch[3])}`;
      const hit = state.comparisons.get(key);
      if (!hit) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(json(hit));
    }
    // GET /repos/{repo}/pulls/{n} → a PR's meta (fetchPrMeta — the "PR opened" link's best-effort
    // title read, issue #907). Served from the openPrs entry when one names this number.
    const pullMatch = path.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
    if (method === "GET" && pullMatch) {
      const number = Number(pullMatch[2]);
      for (const [branch, hit] of state.openPrs) {
        if (hit.number === number) {
          return Promise.resolve(
            json({ title: `PR #${number}`, body: "", head: { ref: branch }, base: { ref: hit.base ?? state.defaultBranch } }),
          );
        }
      }
      return Promise.resolve(json({ title: `PR #${number}`, body: "", head: { ref: null }, base: { ref: state.defaultBranch } }));
    }
    // GET /repos/{repo}/issues/{n}/comments → the issue's comments (the "PR opened" marker dedupe
    // scan, issue #907). POST appends a comment.
    const commentsMatch = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/);
    if (commentsMatch) {
      const issueNumber = Number(commentsMatch[2]);
      if (method === "GET") return Promise.resolve(json(state.issueComments.get(issueNumber) ?? []));
      if (method === "POST") {
        // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
        const body = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
        const list = state.issueComments.get(issueNumber) ?? [];
        list.push({ body: String(body.body ?? "") });
        state.issueComments.set(issueNumber, list);
        return Promise.resolve(json({ id: list.length }, 201));
      }
    }
    // GET /repos/{repo}/issues/{n}/sub_issues → the native sub-issue listing (issue #1954: the
    // pre-plan discovery worker). Hermetic suites model an undecomposed epic → `[]`; a 404 here would
    // (correctly) fail discovery closed, since an unreadable listing is never "no children".
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/sub_issues$/.test(path)) {
      return Promise.resolve(json([]));
    }
    // GET /user → the viewer login (issue #1349).
    if (method === "GET" && path === "/user") {
      if (state.viewerLogin === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(json({ login: state.viewerLogin }));
    }
    // GET /repos/{repo}/issues/{n} → the issue's assignees; POST/DELETE …/assignees mutate them (#1349).
    const issueMatch = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/);
    if (method === "GET" && issueMatch) {
      const n = Number(issueMatch[2]);
      return Promise.resolve(json({ number: n, assignees: (state.assignees.get(n) ?? []).map((login) => ({ login })) }));
    }
    const assigneesMatch = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/assignees$/);
    if (assigneesMatch && (method === "POST" || method === "DELETE")) {
      const n = Number(assigneesMatch[2]);
      // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
      const body = JSON.parse(String(init?.body ?? "{}")) as { assignees?: string[] };
      const names = body.assignees ?? [];
      const cur = state.assignees.get(n) ?? [];
      const next = method === "POST" ? [...cur, ...names.filter((x) => !cur.includes(x))] : cur.filter((x) => !names.includes(x));
      state.assignees.set(n, next);
      return Promise.resolve(json({ number: n, assignees: next.map((login) => ({ login })) }, method === "POST" ? 201 : 200));
    }
    // Any other endpoint is a best-effort read the sealed transport used to skip → 404 (null).
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

/** Install the hermetic admit-github stub: pin the `token` transport with a dummy token and swap
 *  `globalThis.fetch`. Returns a restore function that reverts env + fetch and clears the
 *  default-branch cache so no state leaks between suites. */
export function installAdmitGithub(state: AdmitGithubState): () => void {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "e2e-admit-token";
  resetDefaultBranchCache();
  globalThis.fetch = admitFetch(state) as typeof fetch;
  return () => {
    globalThis.fetch = prevFetch;
    resetDefaultBranchCache();
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  };
}
