import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { readWipCheckpoint } from "./wipCheckpoint.ts";

const engine = {
  searchVariables: async () => [{ name: "repo", value: JSON.stringify("o/r"), scopeKey: "P1", isTruncated: false }],
} as unknown as Parameters<typeof readWipCheckpoint>[0];
const job = { processInstanceKey: "P1", elementInstanceKey: "E1" };
const sha = "a".repeat(40);

test("#891 an unreadable checkpoint commit throws rather than reading as no progress", async () => {
  const github = { fetchRefSha: async () => sha, readGithubJson: async () => null };
  await assertRejects(() => readWipCheckpoint(engine, job, "t", github));
});

test("#891 a readable checkpoint carries its commit time", async () => {
  const github = {
    fetchRefSha: async () => sha,
    readGithubJson: async () => ({ committer: { date: "2026-01-01T00:20:00Z" } }),
  };
  assertEquals(await readWipCheckpoint(engine, job, "t", github), { ref: "refs/nano/wip/E1", sha, committedAt: "2026-01-01T00:20:00.000Z" });
  assertEquals(await readWipCheckpoint(engine, job, "t", { ...github, fetchRefSha: async () => null }), null);
});
