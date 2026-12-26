import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { CheckpointRepoUncertainError, readWipCheckpoint, wipCheckpointExists } from "./wipCheckpoint.ts";

const engine = {
  searchVariables: async () => [{ name: "repo", value: JSON.stringify("o/r"), scopeKey: "P1", isTruncated: false }],
} as unknown as Parameters<typeof readWipCheckpoint>[0];
const job = { processInstanceKey: "P1", elementInstanceKey: "E1" };
const sha = "a".repeat(40);
const commit = { committer: { date: "2026-01-01T00:20:00Z" } };
/** GitHub as the checkpoint reader sees it: the matching-refs listing, then the commit. */
const github = (listing: unknown, commitBody: unknown = commit) => ({
  readGithubJson: async (path: string) => (path.includes("/git/matching-refs/") ? listing : commitBody),
});
const listed = (key: string, target: string = sha) => ({ ref: `refs/nano/wip/${key}`, object: { sha: target } });

test("#891 an unreadable checkpoint commit throws rather than reading as no progress", async () => {
  await assertRejects(() => readWipCheckpoint(engine, job, "t", github([listed("E1")], null)));
});

test("#891 a readable checkpoint carries its commit time", async () => {
  assertEquals(await readWipCheckpoint(engine, job, "t", github([listed("E1")])), { ref: "refs/nano/wip/E1", sha, committedAt: "2026-01-01T00:20:00.000Z" });
  assertEquals(await readWipCheckpoint(engine, job, "t", github([])), null);
});

const vars = (rows: Record<string, unknown>, xml: string | null = null) =>
  ({
    searchVariables: async ({ name }: { name: string }) =>
      name in rows ? [{ name, value: JSON.stringify(rows[name]), scopeKey: "P1", isTruncated: false }] : [],
    searchProcessInstances: async () => [{ processInstanceKey: "P1", processDefinitionKey: "D1", state: "ACTIVE" }],
    getProcessDefinitionXml: async () => xml,
  }) as unknown as Parameters<typeof readWipCheckpoint>[0];
const asking = () => {
  const seen: string[] = [];
  return { seen, github: { readGithubJson: async (path: string) => { seen.push(path.split("/").slice(1, 3).join("/")); return []; } } };
};
const neverAsked = {
  readGithubJson: async (): Promise<unknown> => { throw new Error("GitHub must not be asked"); },
};

test("#891 a job without a task occurrence key has an unknown checkpoint, never absent", async () => {
  await assertRejects(() => readWipCheckpoint(engine, { ...job, elementInstanceKey: null }, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#891 a run naming no repository has an unknown checkpoint; a matching checkout is looked up", async () => {
  await assertRejects(() => readWipCheckpoint(vars({}), job, "t", neverAsked), CheckpointRepoUncertainError);
  const same = vars({ repo: "o/r", "io.nanobpm.agentTask": { repository: { url: "https://github.com/o/r.git" } } });
  const { seen, github } = asking();
  assertEquals(await readWipCheckpoint(same, job, "t", github), null);
  assertEquals(seen, ["o/r"]);
});

const nodeXml = `<bpmn:definitions>
  <bpmn:serviceTask id="n1_task" name="n1">
    <bpmn:extensionElements>
      <zeebe:taskHeaders>
        <zeebe:header key="io.nanobpm.agentTask.repository.url" value="https://github.com/h/node.git" />
      </zeebe:taskHeaders>
    </bpmn:extensionElements>
  </bpmn:serviceTask>
  <bpmn:serviceTask id="n2_task" name="n2" />
</bpmn:definitions>`;

test("#2003 a delivery node's header-only repository is the one looked up", async () => {
  const { seen, github } = asking();
  assertEquals(await readWipCheckpoint(vars({}, nodeXml), { ...job, elementId: "n1_task" }, "t", github), null);
  assertEquals(seen, ["h/node"]);
});

test("#2003 unreadable task headers leave the checkpoint unknown, never absent", async () => {
  await assertRejects(() => readWipCheckpoint(vars({ repo: "o/r" }, null), { ...job, elementId: "n1_task" }, "t", neverAsked), CheckpointRepoUncertainError);
  await assertRejects(() => readWipCheckpoint(vars({ repo: "o/r" }, nodeXml), { ...job, elementId: "missing" }, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#2003 a fork merge agent's checkpoint is looked up on the fork it checks out, not the base", async () => {
  const { seen, github } = asking();
  const fork = vars({ repo: "o/r", "io.nanobpm.agentTask": repoEnvelopeVars("o/r", "head", "main", null, "head", "f/r")["io.nanobpm.agentTask"] }, nodeXml);
  assertEquals(await readWipCheckpoint(fork, { ...job, elementId: "n2_task" }, "t", github), null);
  assertEquals(seen, ["f/r"]);
});

test("#2003 task headers are read in any attribute order and quote style", async () => {
  const xml = `<bpmn:serviceTask id="n1_task"><zeebe:taskHeaders><zeebe:header value='https://github.com/h/node.git' key='io.nanobpm.agentTask.repository.url'/></zeebe:taskHeaders></bpmn:serviceTask>`;
  const { seen, github } = asking();
  assertEquals(await readWipCheckpoint(vars({ repo: "o/r" }, xml), { ...job, elementId: "n1_task" }, "t", github), null);
  assertEquals(seen, ["h/node"]);
  const broken = `<bpmn:serviceTask id="n1_task"><zeebe:taskHeaders><zeebe:header key="io.nanobpm.agentTask.repository.url"/></zeebe:taskHeaders></bpmn:serviceTask>`;
  await assertRejects(() => readWipCheckpoint(vars({ repo: "o/r" }, broken), { ...job, elementId: "n1_task" }, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#2003 a truncated or malformed checkout override leaves the checkpoint unknown, never the header repo", async () => {
  for (const row of [
    { value: '{"repository":{"url":"https://github.com/f/fo', isTruncated: true },
    { value: "{not json", isTruncated: false },
  ]) {
    const engine = {
      searchVariables: async ({ name }: { name: string }) => (name === "io.nanobpm.agentTask" ? [{ name, scopeKey: "P1", ...row }] : []),
      searchProcessInstances: async () => [{ processInstanceKey: "P1", processDefinitionKey: "D1", state: "ACTIVE" }],
      getProcessDefinitionXml: async () => nodeXml,
    } as unknown as Parameters<typeof readWipCheckpoint>[0];
    await assertRejects(() => readWipCheckpoint(engine, { ...job, elementId: "n1_task" }, "t", neverAsked), CheckpointRepoUncertainError);
  }
});

test("#2003 a checkout URL is matched case-insensitively on the host; an unresolvable one never falls back to the base", async () => {
  const { seen, github } = asking();
  assertEquals(await readWipCheckpoint(vars({ repo: "o/r", "io.nanobpm.agentTask": { repository: { url: "https://GitHub.com/f/r.git" } } }), job, "t", github), null);
  assertEquals(seen, ["f/r"]);
  const odd = vars({ repo: "o/r", "io.nanobpm.agentTask": { repository: { url: "git@github.com:f/r.git" } } });
  await assertRejects(() => readWipCheckpoint(odd, job, "t", neverAsked), CheckpointRepoUncertainError);
});

const scoped = (rows: { name: string; value: unknown; scopeKey: string }[], xml: string | null = nodeXml) =>
  ({
    searchVariables: async ({ name }: { name: string }) =>
      rows.filter((r) => r.name === name).map((r) => ({ name: r.name, value: JSON.stringify(r.value), scopeKey: r.scopeKey, isTruncated: false })),
    searchProcessInstances: async () => [{ processInstanceKey: "P1", processDefinitionKey: "D1", state: "ACTIVE" }],
    getProcessDefinitionXml: async () => xml,
  }) as unknown as Parameters<typeof readWipCheckpoint>[0];
const env = (r: string) => ({ repository: { url: `https://github.com/${r}.git` } });

test("#2003 the watched task's own envelope wins over the root's; an unplaceable disagreeing scope is unknown", async () => {
  const { seen, github } = asking();
  const own = scoped([{ name: "io.nanobpm.agentTask", value: env("o/base"), scopeKey: "P1" }, { name: "io.nanobpm.agentTask", value: env("f/fork"), scopeKey: "E1" }]);
  assertEquals(await readWipCheckpoint(own, job, "t", github), null);
  assertEquals(seen, ["f/fork"]);
  const sibling = scoped([{ name: "io.nanobpm.agentTask", value: env("o/base"), scopeKey: "P1" }, { name: "io.nanobpm.agentTask", value: env("f/fork"), scopeKey: "S9" }]);
  await assertRejects(() => readWipCheckpoint(sibling, job, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#2003 a repository-object override is read like provisioning reads it, over the header repo", async () => {
  const { seen, github } = asking();
  const obj = scoped([{ name: "io.nanobpm.agentTask.repository", value: { url: "https://github.com/f/fork.git" }, scopeKey: "P1" }]);
  assertEquals(await readWipCheckpoint(obj, { ...job, elementId: "n1_task" }, "t", github), null);
  assertEquals(seen, ["f/fork"]);
});

const checkpoint = { processInstanceKey: "P1", ref: "refs/nano/wip/42", elementId: null };

test("#2039 a handed-over checkpoint exists unless the readable repository has no such ref", async () => {
  assertEquals(await wipCheckpointExists(engine, checkpoint, "t", github([listed("42"), listed("420")])), true);
  assertEquals(await wipCheckpointExists(engine, checkpoint, "t", github([])), false);
  // The listing matches by prefix: another task's ref is not this checkpoint.
  assertEquals(await wipCheckpointExists(engine, checkpoint, "t", github([listed("420")])), false);
  assertEquals(await wipCheckpointExists(engine, { ...checkpoint, ref: "refs/heads/x" }, "t", neverAsked), false);
  await assertRejects(() => wipCheckpointExists(vars({}), checkpoint, "t", neverAsked), CheckpointRepoUncertainError);
});

test("#2039 a malformed ref listing leaves the checkpoint unknown, never absent", async () => {
  for (const listing of [null, {}, [null], [{ object: { sha } }], [{ ref: "refs/nano/wip/42" }], [listed("42", "")]]) {
    await assertRejects(() => wipCheckpointExists(engine, checkpoint, "t", github(listing)));
  }
});

test("#2039 a repository the credential lost access to (404) leaves the checkpoint unknown, never absent", async () => {
  const prevFetch = globalThis.fetch;
  const prevMode = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  try {
    await assertRejects(() => wipCheckpointExists(engine, checkpoint, "t"));
    await assertRejects(() => readWipCheckpoint(engine, job, "t"));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevMode;
  }
});
