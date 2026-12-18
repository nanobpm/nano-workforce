import assert from "node:assert/strict";
import { test } from "node:test";
import { TranscriptStore } from "@nanobpm/agentic/transcript";
import { envContracts } from "../contracts.ts";
import { TRANSCRIPT_SECRET_ENV_KEYS, transcriptSecrets } from "./transcriptSecrets.ts";

test("transcriptSecrets collects set, non-blank secret values once", () => {
  const env = { NANO_AGENTIC_SECRET: " s3cret-agentic ", GITHUB_TOKEN: "s3cret-agentic", CAMUNDA_CLIENT_SECRET: " " };
  assert.deepEqual(transcriptSecrets(env), ["s3cret-agentic"]);
  assert.ok(TRANSCRIPT_SECRET_ENV_KEYS.includes("NANO_AGENTIC_SECRET"));
  assert.ok(TRANSCRIPT_SECRET_ENV_KEYS.includes("GITHUB_TOKEN"));
});

test("the pinned agentic TranscriptStore exposes registerSecrets (>= 0.16.1)", () => {
  assert.equal(typeof TranscriptStore.prototype.registerSecrets, "function");
});

test("TRANSCRIPT_SECRET_ENV_KEYS is exactly the registry's secret: true keys", () => {
  const declared = envContracts().filter((c) => c.secret === true).map((c) => c.name).sort();
  assert.deepEqual([...TRANSCRIPT_SECRET_ENV_KEYS].sort(), declared);
  assert.ok(declared.length > 0);
});
