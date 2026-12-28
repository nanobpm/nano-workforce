// Tests for the cooperative abandon-check helpers (issue #76).
import { test } from "node:test";
import { assertEquals, assertNotEquals, assertRejects } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { withTrackingViews } from "../test/trackingViews.ts";
import {
  abandonStatusForToken,
  abandonTokenFromUrl,
  abandonUrl,
  FENCE_CHECK_COMMAND,
  isAbandoned,
  mintAbandonToken,
  prKeyForAbandonToken,
  renderAbandonBrief,
} from "./abandon.ts";

function memData(): DataLayer {
  const stores: Record<string, any[]> = {};
  function tbl(name: string) {
    const rows = (stores[name] ??= [] as any[]);
    return {
      async insert(row: any) {
        rows.push({ ...row });
        return row.pr_key;
      },
      async findOne(where: any = {}) {
        return rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      },
    };
  }
  return { table: withTrackingViews((n: string) => tbl(n)) } as any as DataLayer;
}

async function seedPr(data: DataLayer, pr_key: string, abandon_token: string, status: string) {
  await data.table("pull_requests", "pr_key").insert({ pr_key, abandon_token, status });
}

test("isAbandoned is true only for the 'abandoned' status", () => {
  assertEquals(isAbandoned("abandoned"), true);
  assertEquals(isAbandoned("converging"), false);
  assertEquals(isAbandoned("converged"), false);
  assertEquals(isAbandoned("merged"), false);
  assertEquals(isAbandoned(null), false);
  assertEquals(isAbandoned(undefined), false);
});

test("mintAbandonToken is url-safe, unpadded, and unique", () => {
  const a = mintAbandonToken();
  const b = mintAbandonToken();
  assertNotEquals(a, b);
  assertEquals(/^[A-Za-z0-9_-]+$/.test(a), true, "base64url, no padding");
  assertEquals(a.includes("="), false);
});

test("abandonUrl carries the token on the query string (url-encoded)", () => {
  assertEquals(
    abandonUrl("tok+/=", "https://host"),
    "https://host/app/api/hooks/abandon?token=tok%2B%2F%3D",
  );
});

test("abandonTokenFromUrl round-trips the token minted into an abandonUrl", () => {
  const tok = mintAbandonToken();
  assertEquals(abandonTokenFromUrl(abandonUrl(tok, "https://host")), tok);
  // url-special tokens survive the encode/decode round-trip too.
  assertEquals(abandonTokenFromUrl(abandonUrl("tok+/=", "https://host")), "tok+/=");
});

test("abandonTokenFromUrl returns undefined for absent/tokenless/garbage input", () => {
  assertEquals(abandonTokenFromUrl(undefined), undefined);
  assertEquals(abandonTokenFromUrl(null), undefined);
  assertEquals(abandonTokenFromUrl(""), undefined);
  assertEquals(abandonTokenFromUrl("https://host/app/api/hooks/abandon"), undefined, "no token param");
  assertEquals(abandonTokenFromUrl("not a url"), undefined, "unparseable input never throws");
});

test("renderAbandonBrief embeds the concrete URL and the stop contract", () => {
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=tok");
  assertEquals(brief.includes("https://host/app/api/hooks/abandon?token=tok"), true);
  assertEquals(brief.includes("abandoned"), true);
  assertEquals(brief.includes("Abort"), true);
  // A 404 (torn-down run) must still abort: the brief captures the HTTP status explicitly.
  assertEquals(brief.includes("%{http_code}"), true);
  assertEquals(/HTTP \*\*404\*\*[^\n]*\n?[^\n]*\*\*abort\*\*/.test(brief), true, "a 404 still aborts");
});

test("renderAbandonBrief makes the worker fence primary and the URL non-gating (issue #981)", () => {
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=tok");
  // Fence first, via the plugin's contract (c8ctl-plugin-nano#320): fence-check exit codes + $NANO_FENCE.
  assertEquals(brief.indexOf(FENCE_CHECK_COMMAND) < brief.indexOf("https://host/app/api/hooks/abandon"), true);
  assertEquals(/exit \*\*1\*\*[^\n]*\*\*abort\*\*/.test(brief), true, "lost lease aborts");
  assertEquals(brief.includes("exit **75**"), true, "transient fence result is defined");
  assertEquals(brief.includes("$NANO_FENCE"), true);
  // A PR closed on GitHub doesn't cancel the engine run, so gh is checked too.
  assertEquals(/gh pr view <number>[^\n]*--json state/.test(brief), true);
  // Unreachable URL + fence held -> proceed; no fence (older worker) -> fail closed as before.
  assertEquals(/cannot connect[\s\S]*with the fence in use[\s\S]*\*\*proceed\*\*/.test(brief), true);
  assertEquals(/without the fence[\s\S]*\*\*abort\*\* \(fail closed/.test(brief), true);
  // The old fail-closed-on-any-curl-failure gate must be gone.
  assertEquals(brief.includes("curl -fsS"), false);
});

test("renderAbandonBrief: inconclusive fence still checks the PR, uses $NANO_FENCE, no shared temp file (#984 review)", () => {
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=tok");
  // An inconclusive fence must not skip the GitHub PR-state check.
  assertEquals(/exit \*\*75\*\*[\s\S]*?still run step 2/.test(brief), true);
  assertEquals(/exit \*\*75\*\*[^\n]*\n?[^\n]*fall back to step 3/.test(brief), false);
  // A checker without socket/token (container job) falls back to the $NANO_FENCE file.
  assertEquals(/exit \*\*75\*\*[\s\S]*?\$NANO_FENCE\\?` is set, use the fence file/.test(brief), true);
  // No shared host path for the response: concurrent jobs would race on it.
  assertEquals(/-o\s+\/tmp\//.test(brief), false);
  assertEquals(brief.includes("/tmp/"), false);
});

test("renderAbandonBrief forbids delegating the check to a sub-agent (issue #678)", () => {
  // A non-Claude agent (e.g. qwen) that hands this shell command to a shell-less
  // `general-purpose` sub-agent deadlocks: the sub-agent has no shell, produces no
  // output, and the worker's idle timeout kills the round. The brief must steer the
  // agent to run the check inline with its OWN shell and never delegate it.
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=tok");
  // Not merely that it *mentions* sub-agents/inline — it must explicitly PROHIBIT delegation, so a
  // future edit that softened the brief into *encouraging* delegation would fail this test.
  assertEquals(/do \*\*not\*\* delegate it to a\s+sub-?agent/i.test(brief), true, "explicitly forbids delegating to a sub-agent");
  assertEquals(/inline/i.test(brief), true, "tells the agent to run it inline");
});

test("renderAbandonBrief degrades gracefully when the agent has no shell (issue #678)", () => {
  // The check is ADVISORY over an airtight harness job-fence (issue #76 layer 2). An
  // agent that cannot run a shell command at all must be told to SKIP and proceed
  // rather than thrash/hang — the harness job-fence (issue #76 layer 2) still fences
  // a cancelled run, so a skipped check degrades safely rather than promising full
  // independent enforcement.
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=tok");
  assertEquals(/skip this check/i.test(brief), true, "offers a skip path");
  // Assert the actual anti-deadlock contract, not an explanatory word: a shell-less agent must be
  // told its lack of a shell is NOT a failed check, and must be forbidden from stalling/hanging.
  assertEquals(/not (a )?failed check/i.test(brief), true, "no shell is not treated as a failed check");
  assertEquals(/never stall,.*hang/i.test(brief), true, "forbids stalling/hanging when it can't run curl");
});

test("prKeyForAbandonToken resolves a known token and rejects unknowns", async () => {
  const data = memData();
  await seedPr(data, "o/r#1", "tok", "converging");
  assertEquals(await prKeyForAbandonToken(data, "tok"), "o/r#1");
  assertEquals(await prKeyForAbandonToken(data, "nope"), undefined);
  assertEquals(await prKeyForAbandonToken(data, ""), undefined);
});

test("abandonStatusForToken derives abandoned from the row status", async () => {
  const data = memData();
  await seedPr(data, "o/r#1", "live", "converging");
  await seedPr(data, "o/r#2", "dead", "abandoned");
  assertEquals(await abandonStatusForToken(data, "live"), {
    prKey: "o/r#1",
    status: "converging",
    abandoned: false,
  });
  assertEquals(await abandonStatusForToken(data, "dead"), {
    prKey: "o/r#2",
    status: "abandoned",
    abandoned: true,
  });
  assertEquals(await abandonStatusForToken(data, "nope"), undefined);
});

test("abandonStatusForToken stops the agent of a run that is held after a restore (issue #2041)", async () => {
  const data = memData();
  await seedPr(data, "o/r#3", "tok", "held");
  assertEquals(await abandonStatusForToken(data, "tok"), { prKey: "o/r#3", status: "held", abandoned: true });
});

test("abandonStatusForToken aborts a MERGED PR whose owning run was terminated (owner_terminated)", async () => {
  // derived_status reports a landed PR as `merged` even when its run was terminated (#959), so the
  // cancellation signal rides the separate owner_terminated column — terminating a redundant
  // post-merge round must still tell its agent to stop.
  const data = memData();
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "o/r#4",
    abandon_token: "landed-term",
    status: "merged",
    merged_at: "t",
    owner_terminated: 1,
  });
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "o/r#5",
    abandon_token: "landed-live",
    status: "merged",
    merged_at: "t",
    owner_terminated: null,
  });
  assertEquals(await abandonStatusForToken(data, "landed-term"), {
    prKey: "o/r#4",
    status: "merged",
    abandoned: true,
  });
  assertEquals(await abandonStatusForToken(data, "landed-live"), {
    prKey: "o/r#5",
    status: "merged",
    abandoned: false,
  });
});

test("abandonStatusForToken fails CLOSED on a non-string derived status", async () => {
  // A malformed/missing derived_status must never be reported as `abandoned:false`
  // (that would let a cancelled run proceed with irreversible side effects). It throws
  // instead, which the operation dispatcher maps to a 500 so the agent's `curl -f` aborts.
  const data = memData();
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "o/r#3",
    abandon_token: "weird",
    status: 123,
  });
  await assertRejects(() => abandonStatusForToken(data, "weird"), Error, "is not a string");
});

test("renderAbandonBrief: a bare fence-check exit 1 is inconclusive, not cancelled (issue #1119)", () => {
  // A live PR-only convergence round (camunda-8-js-sdk#918) aborted because fence-check exited 1
  // while the app answered abandoned:false and the engine later accepted the job's completion — the
  // lease was held. Exit 1 is also node's/c8's generic crash code, so only a corroborated loss aborts.
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=t");
  assertEquals(/exit \*\*1\*\* \*\*with corroboration\*\*/.test(brief), true);
  assertEquals(/with corroboration[\s\S]*\$NANO_FENCE\\?` file now exists/.test(brief), true);
  assertEquals(/bare exit 1[\s\S]*?\*\*inconclusive\*\*/.test(brief), true);
  assertEquals(/uncorroborated exit 1, or any other code → inconclusive/.test(brief), true);
  assertEquals(/Inconclusive is never "cancelled"/.test(brief), true);
  // An uncorroborated exit 1 must never be mapped straight to "the run was cancelled".
  assertEquals(/exit \*\*1\*\* → the job is lost \(the run was cancelled\)/.test(brief), false);
});

test("renderAbandonBrief: an inconclusive fence + unreachable URL is a fail-closed stop, not a cancel (issue #1119)", () => {
  const brief = renderAbandonBrief("https://host/app/api/hooks/abandon?token=t");
  assertEquals(/\*\*stop\*\* without acting \(fail closed, as before\)[\s\S]*NOT a\s+cancellation/.test(brief), true);
  assertEquals(/fence was inconclusive[^\n]*\n[^\n]*→\s*\*\*abort\*\*/.test(brief), false);
  // No ungrounded fence-check output markers: the output text is not a declared contract.
  assertEquals(/lease-lost|job-gone/.test(brief), false);
});

test("abandonStatusForToken reports a live PR-only convergence run (no feature parent) as not abandoned (issue #1119)", async () => {
  // A `kind: pr` run has no feature/epic owner row; its liveness comes from its own PR row alone.
  const data = memData();
  await data.table("pull_requests", "pr_key").insert({
    pr_key: "camunda/camunda-8-js-sdk#918",
    abandon_token: "pr-only",
    status: "converging",
    feature_key: null,
    owner_terminated: null,
  });
  assertEquals(await abandonStatusForToken(data, "pr-only"), {
    prKey: "camunda/camunda-8-js-sdk#918",
    status: "converging",
    abandoned: false,
  });
});
