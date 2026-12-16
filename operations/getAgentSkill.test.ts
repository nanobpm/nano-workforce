// Tests for GET /app/api/agent/skill → operation `getAgentSkill` (ADR 0058 OpenAPI surface).
// The SKILL.md markdown is served as the `skill` field with any example keyed to the request's
// control-API base. Mirrors the getAgentInstructions test's request shape and shared-secret guard.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { noopLog } from "../test/log.ts";
import handler from "./getAgentSkill.ts";

const app = { log: noopLog() } as any as AppApi;

function input(headers: Record<string, string> = {}, path = "/app/api/agent/skill") {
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

test("returns 200 with the SKILL.md markdown and metadata", async () => {
  const r = (await handler(input(), app)) as any;
  assertEquals(r.status, 200);
  assertEquals(r.body.format, "markdown");
  assert("appVersion" in r.body); // nullable, but always present
  assert(typeof r.body.generatedAt === "string" && r.body.generatedAt.length > 0);
  assert(typeof r.body.baseUrl === "string" && r.body.baseUrl.length > 0);
  assert(typeof r.body.skill === "string" && r.body.skill.length > 200);
});

test("the default skill is the c8ctl bootstrap (issue #1310)", async () => {
  const md = ((await handler(input(), app)) as any).body.skill as string;
  assert(md.includes("name: nano-workforce\n"), "carries the bootstrap frontmatter");
  assert(md.includes("npm i -g @camunda8/cli"), "installs c8ctl");
  assert(md.includes("c8ctl extension add nwf") && md.includes("--operator"), "adds the extension with operator ops");
  assert(md.includes("c8ctl nwf version"), "smoke-tests the extension");
  assert(md.includes("c8ctl extension update nwf"), "refreshes a stale spec");
  assert(md.includes("variant=driver"), "fetches the driver skill");
  assert(md.includes("https://github.com/camunda/c8ctl/issues/1422"), "TODO links the upstream per-profile fix");
  assert(!/__[A-Z_]+__/.test(md), "no unsubstituted placeholder");
});

test("bootstrap renders a standalone deploy's spec/base paths", async () => {
  const md = ((await handler(input({ host: "wf.example.com:3000" }), app)) as any).body.skill as string;
  assert(md.includes("--spec /app/api-docs/openapi.json \\\n  --base-url /app/api "), "relative paths");
  assert(md.includes("--spec http://wf.example.com:3000/app/api-docs/openapi.json"), "absolute spec URL");
  assert(md.includes("--base-url http://wf.example.com:3000/app/api "), "absolute API base");
});

test("bootstrap renders the console app-view prefix's spec/base paths", async () => {
  const r = input(
    { host: "agents.example.ts.net", "x-forwarded-proto": "https" },
    "/console/app-view/Workforce/app/api/agent/skill",
  );
  const md = ((await handler(r, app)) as any).body.skill as string;
  assert(
    md.includes("--spec /console/app-view/Workforce/app/api-docs/openapi.json \\\n  --base-url /console/app-view/Workforce/app/api "),
    "relative paths carry the app-view prefix",
  );
  assert(md.includes("https://agents.example.ts.net/console/app-view/Workforce/app/api-docs/openapi.json"));
  assert(md.includes("https://agents.example.ts.net/console/app-view/Workforce/app/mcp"), "MCP alternative URL");
});

test("variant=driver serves the generic driver skill", async () => {
  const r = input({ host: "wf.example.com" });
  r.query = { variant: "driver" } as any;
  const md = ((await handler(r, app)) as any).body.skill as string;
  assert(md.includes("name: nano-workforce-driver"), "driver frontmatter");
  assert(md.includes("http://wf.example.com/app/api"), "renders this instance's base");
  assert(!/__[A-Z_]+__/.test(md), "no unsubstituted placeholder");
  // No machine-specific details from the operator's private skill (issue #1310).
  for (const leak of ["agents-vm", "58081", "omarchy", "merlin", "tail685e11", "d8ctl"]) {
    assert(!md.toLowerCase().includes(leak), `driver skill leaks machine-specific detail: ${leak}`);
  }
});

test("an unknown variant is a 400", async () => {
  const r = input();
  r.query = { variant: "nope" } as any;
  const res = (await handler(r, app)) as any;
  assertEquals(res.status, 400);
  assertEquals(res.body.issues[0].path, "variant");
});

test("baseUrl is keyed to the request's control-API base; no placeholder leaks", async () => {
  const forwarded = input({ host: "wf.example.com", "x-forwarded-proto": "https" });
  const body = (await handler(forwarded, app)) as any;
  assertEquals(body.body.baseUrl, "https://wf.example.com/app/api");
  assert(!body.body.skill.includes("__BASE__"), "no unsubstituted __BASE__ placeholder");
});

test("x-forwarded-proto is restricted to http/https", async () => {
  const spoofed = input({ host: "wf.example.com", "x-forwarded-proto": "javascript" });
  const body = (await handler(spoofed, app)) as any;
  assertEquals(body.body.baseUrl, "http://wf.example.com/app/api", "unsafe scheme falls back to http");
});

test("shared-secret guard rejects a missing/wrong secret when configured", async () => {
  const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
  process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cr3t";
  try {
    // SECRET is bound at import time, so import a cache-busted copy to observe the guard.
    const mod = await import(`./getAgentSkill.ts?guard=${Date.now()}`);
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
