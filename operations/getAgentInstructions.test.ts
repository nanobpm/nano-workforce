// Tests for GET /app/api/agent → operation `getAgentInstructions` (ADR 0058 OpenAPI surface).
// The guide markdown is served as the `instructions` field with its examples keyed to the request's
// control-API base + the configured engine base. Mirrors the getVersion test's request shape and
// shared-secret guard pattern.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { noopLog } from "../test/log.ts";
import handler from "./getAgentInstructions.ts";

const app = { log: noopLog() } as any as AppApi;

function input(headers: Record<string, string> = {}, path = "/app/api/agent") {
  return {
    req: {
      method: "GET",
      path,
      query: new URLSearchParams(),
      headers: new Headers(headers),
      text: async () => "",
    } as any,
    params: {},
    query: {},
    body: undefined,
  };
}

test("returns 200 with the markdown guide and metadata", async () => {
  const r = (await handler(input(), app)) as any;
  assertEquals(r.status, 200);
  assertEquals(r.body.format, "markdown");
  assert("appVersion" in r.body); // nullable, but always present
  assert(typeof r.body.generatedAt === "string" && r.body.generatedAt.length > 0);
  assert(typeof r.body.baseUrl === "string" && r.body.baseUrl.length > 0);
  assert(typeof r.body.engineBase === "string" && r.body.engineBase.length > 0);
  assert(typeof r.body.instructions === "string" && r.body.instructions.length > 200);
});

test("the guide covers every capability the endpoint promises", async () => {
  const md = ((await handler(input(), app)) as any).body.instructions as string;
  // Submit a PR (converge vs. merge), submit an epic, answer escalations…
  assert(md.includes("start/convergence-loop"), "covers submitting a PR for convergence");
  assert(md.includes("autoMerge"), "documents the per-request merge control");
  // Issue #916: the guide must document where to READ merge intent (the `/status` merge block) and
  // that writing variables onto a running loop is not the way to change it. The legacy inverted
  // `convergeOnly` name appears ONLY inside that sanctioned fallback explanation (a pre-`autoMerge`
  // loop exposes its intent solely as `convergeOnly`) — never as a control the agent can set.
  assert(md.includes('"merge": { "requested"'), "documents the /status merge block");
  assert(md.includes("blockedBy"), "documents the env / human-approval distinction");
  assert(
    md.includes("no supported way to flip merge"),
    "warns that writing variables onto a running loop is a no-op",
  );
  const legacyMentions = md.split("\n").filter((l) => l.includes("convergeOnly"));
  assert(legacyMentions.length <= 1, `legacy convergeOnly appears only in the #916 fallback note; got: ${legacyMentions.join(" | ")}`);
  assert(
    legacyMentions.length === 1 && legacyMentions[0].includes("invert"),
    "the one convergeOnly mention is the read-side fallback note (read it and invert it)",
  );
  assert(md.includes("start/plan-fanout"), "covers submitting an epic");
  assert(md.includes("complete-user-task"), "covers answering escalations via the native user-task door");
  // …debug the system.
  assert(md.includes("/jobs/search") && md.includes("/incidents/search"), "covers engine REST debugging");
  assert(md.includes("processKey") || md.includes("process_key"), "relates instances to PRs");
  assert(md.includes("resources/processes") && md.includes("prompts/"), "covers debugging models + prompts");
  assert(md.includes("nanobpm/nano-workforce"), "covers raising issues/PRs against the repo");
});

test("the guide documents the delivery-graph surface (ADR 0005)", async () => {
  const md = ((await handler(input(), app)) as any).body.instructions as string;
  // The agent surface: a single compile door that validates + previews + STAGES. There is NO agent
  // start/dispatch door (issue #460) — dispatch is an operator action in the cockpit.
  assert(md.includes("compile-delivery-graph"), "documents the compile+stage door");
  assert(!md.includes("start/delivery-graph"), "does NOT expose an agent start/dispatch door (issue #460)");
  assert(md.includes("propose → compile → stage"), "frames the agent surface as ending at stage");
  // The closed node vocabulary: assert the exact config snippet for each of the four kinds,
  // so the test fails if §9's node-kind table is removed or reworded — not merely if the bare
  // words "agent"/"wait"/"human"/"connector" appear anywhere else in the guide.
  assert(md.includes("agent: { jobType, repository?, baseBranch?, prompt?, converge?, merge?, land?, timeout? }"), "documents the agent node config");
  // Per-node repository provisioning is only enforced at DISPATCH (a run-level fallback can satisfy it),
  // so compile stages an unprovisioned graph silently — the guide must tell the authoring agent to
  // declare `repository` on every agent node, or the operator's Dispatch fails out of the agent's loop.
  assert(md.includes("Provision every `agent` node with a repository"), "documents per-node repository provisioning");
  assert(md.includes("resolve to no repository"), "quotes the dispatch-time failure the agent must pre-empt");
  assert(md.includes("wait: <ReadinessProbe>"), "documents the wait node config");
  assert(md.includes("human?: { formKey?, prompt? }"), "documents the human node config");
  assert(md.includes("connector: { target, dedupeKey?, payload?, timeout? }"), "documents the connector node config");
  // The fact-edge syntax: an edge is `{ from, to }` and `from` may be a qualified `<nodeId>.<fact>`.
  assert(md.includes("each edge is `{ from, to }`"), "documents the edge shape");
  assert(md.includes("qualified `<nodeId>.<fact>`"), "documents the qualified fact-edge syntax");
  // Operator-only dispatch: the compile response carries a digest + navigational reviewUrl and the
  // guide directs the agent to ask an operator to dispatch in the cockpit (no self-service replay).
  assert(md.includes("reviewUrl"), "documents the navigational reviewUrl");
  assert(md.includes("Dispatch is an operator action") || md.includes("Dispatch** in the cockpit"), "documents operator-only dispatch");
  assert(!md.includes("approvalToken"), "the replayable approvalToken flow is gone (issue #460)");
  // The worked example: a human emit node handing a version to a downstream edge.
  assert(md.includes("manual-publish.publishedVersion"), "includes the worked example's human-emit fact edge");
});

test("examples are keyed to the request's control-API base and leave no placeholders", async () => {
  const forwarded = input({ host: "wf.example.com", "x-forwarded-proto": "https" });
  const md = ((await handler(forwarded, app)) as any).body.instructions as string;
  const body = (await handler(forwarded, app)) as any;
  assertEquals(body.body.baseUrl, "https://wf.example.com/app/api");
  assert(md.includes("https://wf.example.com/app/api/version"), "base URL substituted into examples");
  assert(!md.includes("__BASE__"), "no unsubstituted __BASE__ placeholder");
  assert(!md.includes("__ENGINE__"), "no unsubstituted __ENGINE__ placeholder");
});

test("x-forwarded-prefix is prepended to the baseUrl and rendered examples", async () => {
  const proxied = input(
    {
      host: "internal",
      "x-forwarded-host": "nano.ngrok-free.dev",
      "x-forwarded-proto": "https",
      "x-forwarded-prefix": "/console/app-view/Workforce",
    },
  );
  const body = (await handler(proxied, app)) as any;
  assertEquals(body.body.baseUrl, "https://nano.ngrok-free.dev/console/app-view/Workforce/app/api");
  const md = body.body.instructions as string;
  assert(
    md.includes("https://nano.ngrok-free.dev/console/app-view/Workforce/app/api/version"),
    "prefixed base URL substituted into examples",
  );
});

test("a hostile x-forwarded-prefix is ignored rather than reflected into the baseUrl", async () => {
  const hostile = input({ host: "wf.example.com", "x-forwarded-prefix": "https://evil.test" });
  const body = (await handler(hostile, app)) as any;
  assertEquals(body.body.baseUrl, "http://wf.example.com/app/api", "hostile prefix falls back to today's behaviour");
});

test("x-forwarded-proto is restricted to http/https", async () => {
  const spoofed = input({ host: "wf.example.com", "x-forwarded-proto": "javascript" });
  const body = (await handler(spoofed, app)) as any;
  assertEquals(body.body.baseUrl, "http://wf.example.com/app/api", "unsafe scheme falls back to http");
});

test("engine base follows CAMUNDA_REST_ADDRESS / NANOBPMN_BASE_URL", async () => {
  const prevCamunda = process.env["CAMUNDA_REST_ADDRESS"];
  const prevBase = process.env["NANOBPMN_BASE_URL"];
  try {
    delete process.env["CAMUNDA_REST_ADDRESS"];
    process.env["NANOBPMN_BASE_URL"] = "http://engine.internal:8080";
    const r = (await handler(input(), app)) as any;
    assertEquals(r.body.engineBase, "http://engine.internal:8080/v2");
    assert(r.body.instructions.includes("http://engine.internal:8080/v2/jobs/search"));
  } finally {
    if (prevCamunda === undefined) delete process.env["CAMUNDA_REST_ADDRESS"];
    else process.env["CAMUNDA_REST_ADDRESS"] = prevCamunda;
    if (prevBase === undefined) delete process.env["NANOBPMN_BASE_URL"];
    else process.env["NANOBPMN_BASE_URL"] = prevBase;
  }
});

test("shared-secret guard rejects a missing/wrong secret when configured", async () => {
  const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
  process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cr3t";
  try {
    // SECRET is bound at import time, so import a cache-busted copy to observe the guard.
    const mod = await import(`./getAgentInstructions.ts?guard=${Date.now()}`);
    const guarded = mod.default as typeof handler;
    const bad = (await guarded(input(), app)) as any;
    assertEquals(bad.status, 401);
    const ok = (await guarded(input({ "x-hook-secret": "s3cr3t" }), app)) as any;
    assertEquals(ok.status, 200);
  } finally {
    if (prev === undefined) delete process.env["NANO_PR_WEBHOOK_SECRET"];
    else process.env["NANO_PR_WEBHOOK_SECRET"] = prev;
  }
});

test("the guide documents start/feature autoMerge implying converge (issue #1058)", async () => {
  const md = ((await handler(input(), app)) as any).body.instructions as string;
  assert(md.includes("`autoMerge: true` **implies `converge: true`**"), "documents the implication");
  assert(md.includes("autoMerge requires converge: true"), "documents the contradiction 400");
});
