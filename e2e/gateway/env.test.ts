import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTIC_MODE_KEYS, appCaseEnv, gatewayEnv } from "./env.ts";

test("a case with no mode env clears every mode key, whatever the shared pins carry", () => {
  const env = appCaseEnv({ PR_REVIEW_PORT: "1", NANO_AGENTIC_SECRET: "leak", NANO_AGENTIC: "off" }, {});
  for (const k of AGENTIC_MODE_KEYS) assert.equal(env[k], "", k);
  assert.equal(env.PR_REVIEW_PORT, "1");
});

test("a case's own mode env wins over the cleared defaults", () => {
  const env = appCaseEnv({}, { NANO_AGENTIC_SECRET: "s", NANO_AGENTIC: "off" });
  assert.equal(env.NANO_AGENTIC_SECRET, "s");
  assert.equal(env.NANO_AGENTIC, "off");
  assert.equal(env.NANO_PR_WEBHOOK_SECRET, "");
  assert.equal(env.NWF_E2E_HIDE_AGENTIC_MODE, "");
});

test("the gateway env drops inherited mode overrides, config keys and tokens", () => {
  const env = gatewayEnv(
    {
      PATH: "/bin",
      NANO_AGENTIC_SECRET: "leak",
      NANO_PR_WEBHOOK_SECRET: "leak",
      NANO_AGENTIC: "off",
      NWF_E2E_HIDE_AGENTIC_MODE: "1",
      CAMUNDA_REST_ADDRESS: "x",
      GH_TOKEN: "t",
      URBAN_BIND: "all",
      NANO_AGENTIC_ALLOW_WIDE_BIND: "1",
    },
    { PORT: "9" },
  );
  assert.deepEqual(env, { PATH: "/bin", PORT: "9" });
});
