// plan-fanout.bpmn wires the repo lock (issue #1317): acquire before any work, wait on `lock-granted`
// (or a re-check timer), and release on every terminal path. Structural guard over the semantic model.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { lockRunKeyOf } from "./repoLockStore.ts";

const xml = readFileSync(new URL("../resources/processes/plan-fanout.bpmn", import.meta.url), "utf8");
const proc = xml.slice(xml.indexOf("<bpmn:process"), xml.indexOf("</bpmn:process>"));

function flows(): { id: string; source: string; target: string }[] {
  return [...proc.matchAll(/<bpmn:sequenceFlow id="([^"]+)"[^>]*sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map((m) => ({
    id: m[1],
    source: m[2],
    target: m[3],
  }));
}
const into = (id: string) => flows().filter((f) => f.target === id).map((f) => f.source).sort();
const taskType = (id: string) => new RegExp(`<bpmn:serviceTask id="${id}"[\\s\\S]*?taskDefinition type="([^"]+)"`).exec(proc)?.[1];

test("plan-fanout acquires the repo lock before ensure-base-branch, from both readiness exits", () => {
  assertEquals(taskType("lock-acquire"), "lock.acquire");
  assertEquals(into("gw-lock-join"), ["gw-lock-drain", "gw-plan-claim"]);
  // Issue #1668: both readiness exits first take the issue claim.
  assertEquals(into("issue-claim-call"), ["gw-readiness", "readiness-preflight"]);
  assertEquals(into("lock-wait"), ["gw-lock-join"]);
  assertEquals(into("lock-acquire"), ["lock-recheck", "lock-wait-start", "wait-lock"]);
  assertEquals(into("ensure-base-branch"), ["lock-wait"]);
  assertEquals(into("lock-wait-end"), ["gw-lock"]);
  assertEquals(into("gw-wait-lock"), ["gw-lock"]);
});

test("every top-level end event of the started plan is reached only through lock.release", () => {
  const ends = [...proc.matchAll(/<bpmn:endEvent id="([^"]+)"/g)].map((m) => m[1]);
  for (const end of ["End", "EndTasklessDone", "EndLockAbandoned"]) {
    assertEquals(ends.includes(end), true);
    for (let src of into(end)) {
      // The lock-abandon edge records the abandonment AFTER releasing the lock (PR #1504 review).
      if (taskType(src) === "pr.record-plan-abandoned") [src] = into(src);
      // Issue #1668: the plan's issue claim is released right after the lock.
      if (taskType(src) === "pr.issue-claim-release") [src] = into(src);
      assertEquals(taskType(src), "lock.release", `${end} via ${src}`);
    }
  }
});

test("the lock-granted correlation mirrors lockRunKeyOf (plan:<planKey>)", () => {
  const corr = /<bpmn:message id="Message_lockGranted" name="lock-granted">[\s\S]*?correlationKey="([^"]+)"/.exec(xml)?.[1];
  assertEquals(corr, "=&#34;plan:&#34; + planKey");
  assertEquals(lockRunKeyOf({ planKey: "k" }), "plan:k");
});
