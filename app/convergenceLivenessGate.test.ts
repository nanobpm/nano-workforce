// Issue #1023: every agent dispatch in the convergence loop (review-round, adversarial-review, classify-scope and converge-fix-ci) is
// preceded by a `pr.liveness-check` whose gateway ends the loop at EndPrGone when the PR is merged or
// closed — so no agent job is ever sent for a branch that may already be deleted.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";

const flat = readFileSync("resources/processes/convergence-loop.bpmn", "utf8").replace(/\s+/g, " ");
const flows = [...flat.matchAll(/<bpmn:sequenceFlow\b([^>]*?)(\/>|>(.*?)<\/bpmn:sequenceFlow>)/g)].map((m) => ({
  id: /\bid="([^"]+)"/.exec(m[1])?.[1],
  source: /\bsourceRef="([^"]+)"/.exec(m[1])?.[1],
  target: /\btargetRef="([^"]+)"/.exec(m[1])?.[1],
  cond: m[3] ?? "",
}));
const taskType = (id: string) =>
  new RegExp(`<bpmn:serviceTask\\b[^>]*\\bid="${id}"[\\s\\S]*?<zeebe:taskDefinition type="([^"]+)"`).exec(flat)?.[1];

for (const agent of ["review-round", "adversarial-review", "classify-scope", "converge-fix-ci", "assess-closer-look"]) {
  test(`every flow into ${agent} comes from a PR-liveness gate`, () => {
    const inbound = flows.filter((f) => f.target === agent);
    assert(inbound.length > 0);
    for (const f of inbound) {
      const gw = f.source ?? "";
      // The gone arm ends the loop at EndPrGone through its repo-lock release (issue #1316).
      const gone = flows.find((g) => g.source === gw && g.target === "lock-release-gone");
      assert(gone, `${f.id} into ${agent} must leave a gateway with an EndPrGone arm (#1023)`);
      assert(gone!.cond.includes('prGone = "merged"') && gone!.cond.includes('prGone = "closed"'));
      const feeder = flows.find((g) => g.target === gw);
      assert(feeder && taskType(feeder.source ?? "") === "pr.liveness-check", `${gw} must be fed by pr.liveness-check`);
    }
  });
}

test("the liveness invariant covers every senior:* agent task in the convergence loop", () => {
  const agents = [...flat.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)"[^>]*>\s*<bpmn:extensionElements>\s*<zeebe:taskDefinition type="senior:/g)]
    .map((m) => m[1])
    .sort();
  assertEquals(agents, ["adversarial-review", "assess-closer-look", "classify-scope", "converge-fix-ci", "review-round"]);
});

// Issue #2089: the merge loop's agent cells sit in sub-processes, so the gate guards each sub-process entry.
test("every flow into a merge-loop agent sub-process comes from a PR-liveness gate", () => {
  const merge = readFileSync("resources/processes/merge-loop.bpmn", "utf8").replace(/\s+/g, " ");
  const cells = [...merge.matchAll(/<bpmn:subProcess\b[^>]*\bid="([^"]+)".*?<\/bpmn:subProcess>/g)].filter((m) => m[0].includes('type="senior:'));
  assertEquals(cells.map((m) => m[1]).sort(), ["SP_cifix", "SP_rebase"]);
  assertEquals([...merge.matchAll(/type="senior:/g)].length, cells.reduce((n, m) => n + [...m[0].matchAll(/type="senior:/g)].length, 0));
  for (const [, cell] of cells) {
    const inbound = [...merge.matchAll(new RegExp(`sourceRef="([^"]+)" targetRef="${cell}"`, "g"))].map((m) => m[1]);
    assertEquals(inbound.length, 1, `${cell} must be entered only through its liveness gate`);
    const feeder = new RegExp(`sourceRef="([^"]+)" targetRef="${inbound[0]}"`).exec(merge)?.[1];
    assert(new RegExp(`<bpmn:serviceTask id="${feeder}"[^>]*> <bpmn:extensionElements> <zeebe:taskDefinition type="pr.liveness-check"`).test(merge));
  }
});
