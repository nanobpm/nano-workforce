import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { CheckpointRepoUncertainError, readWipCheckpoint } from "./wipCheckpoint.ts";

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

const vars = (rows: Record<string, unknown>) =>
  ({
    searchVariables: async ({ name }: { name: string }) =>
      name in rows ? [{ name, value: JSON.stringify(rows[name]), scopeKey: "P1", isTruncated: false }] : [],
  }) as unknown as Parameters<typeof readWipCheckpoint>[0];
const neverAsked = {
  fetchRefSha: async (): Promise<string | null> => { throw new Error("GitHub must not be asked"); },
  readGithubJson: async () => null,
};

test("#891 a delivery node's checkpoint is unknown, never absent (its repository is in task headers)", async () => {
  await assertRejects(() => readWipCheckpoint(engine, { ...job, deliveryNode: true }, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#891 a job without a task occurrence key has an unknown checkpoint, never absent", async () => {
  await assertRejects(() => readWipCheckpoint(engine, { ...job, elementInstanceKey: null }, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#891 a merge agent on a fork has an unknown checkpoint, never absent", async () => {
  const fork = vars({ repo: "o/r", "io.nanobpm.agentTask": { repository: { url: "https://github.com/f/r.git" } } });
  await assertRejects(() => readWipCheckpoint(fork, job, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#891 a run naming no repository has an unknown checkpoint; a matching checkout is looked up", async () => {
  await assertRejects(() => readWipCheckpoint(vars({}), job, "t", neverAsked), CheckpointRepoUncertainError);
  const same = vars({ repo: "o/r", "io.nanobpm.agentTask": { repository: { url: "https://github.com/o/r.git" } } });
  let asked = "";
  const github = { fetchRefSha: async (repo: string) => { asked = repo; return null; }, readGithubJson: async () => null };
  assertEquals(await readWipCheckpoint(same, job, "t", github), null);
  assertEquals(asked, "o/r");
});
