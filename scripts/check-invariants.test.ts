import { assertNotDottedAgentTaskTarget } from "../app/deliveryGraphCompiler.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILTIN_HYGIENE_PATTERNS,
  badgeColumns,
  checkBadgeColumns,
  checkHygiene,
  checkMessageEnvelopeScalar,
  checkNoCancelActivityTrue,
  checkNoDottedAgentTaskIo,
  checkNoTestRetries,
  formatFinding,
  intDefaultZeroColumns,
  isTestFile,
  hasOperatorDenylist,
  invalidDenylistFindings,
  parseDenylist,
} from "./check-invariants.ts";

test("no-test-retries: red on runner retries, green on plain tests", () => {
  assert.equal(checkNoTestRetries("a.test.ts", 'test("x", { retry: 2 }, () => {});').length, 1);
  assert.equal(checkNoTestRetries(".github/workflows/ci.yml", "      run: npx playwright test --retries=2").length, 1);
  assert.equal(checkNoTestRetries(".github/workflows/ci.yml", "      uses: nick-fields/retry@v3").length, 1);
  assert.equal(checkNoTestRetries("package.json", JSON.stringify({ scripts: { test: "node --test --test-retries 3" } })).length, 1);
  assert.equal(checkNoTestRetries("a.test.ts", "// no retry: 2 here").length, 0);
  assert.equal(checkNoTestRetries("a.test.ts", "const job = { retries: 3 };").length, 0);
});

test("no-cancel-activity-true: red/green", () => {
  assert.equal(checkNoCancelActivityTrue("p.bpmn", '<bpmn:boundaryEvent id="b" cancelActivity="true">').length, 1);
  assert.equal(checkNoCancelActivityTrue("p.bpmn", '<bpmn:boundaryEvent id="b" cancelActivity="false">').length, 0);
});

const shapes = (list: boolean): string =>
  `<nano:shape id="Msg" name="m"><nano:extend name="a" type="string"${list ? ' list="true"' : ""} /></nano:shape>`;
const catchEvent =
  '<bpmn:intermediateCatchEvent id="c"><zeebe:property name="io.nanobpm.dataEnvelope.in" value="Msg" /><bpmn:messageEventDefinition messageRef="m" /></bpmn:intermediateCatchEvent>';
const serviceTask = '<bpmn:serviceTask id="s"><zeebe:property name="io.nanobpm.dataEnvelope.in" value="Msg" /></bpmn:serviceTask>';

test("message-envelope-scalar: red on a list in a message envelope, green elsewhere", () => {
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", shapes(true) + catchEvent).length, 1);
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", shapes(false) + catchEvent).length, 0);
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", shapes(true) + serviceTask).length, 0, "worker I/O shapes may carry lists");
});

test("message-envelope-scalar: resolves an envelope declared on the referenced <bpmn:message>", () => {
  const msg = '<bpmn:message id="Message_m" name="m"><bpmn:extensionElements><zeebe:property name="io.nanobpm.dataEnvelope.in" value="Msg" /></bpmn:extensionElements></bpmn:message>';
  const ev = '<bpmn:intermediateCatchEvent id="c"><bpmn:messageEventDefinition id="d" messageRef="Message_m" /></bpmn:intermediateCatchEvent>';
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", shapes(true) + msg + ev).length, 1);
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", shapes(false) + msg + ev).length, 0);
});

test("no-dotted-agenttask-io: red in BPMN, green for a property header", () => {
  assert.equal(checkNoDottedAgentTaskIo("p.bpmn", '<zeebe:output source="=x" target="io.nanobpm.agentTask.branch.create" />').length, 1);
  assert.equal(checkNoDottedAgentTaskIo("p.bpmn", '<zeebe:property name="io.nanobpm.agentTask.protocol" value="decide" />').length, 0);
});

test("badge-not-int-default-0: red on INTEGER DEFAULT 0, green on nullable", () => {
  const page = { nodes: [{ props: { table: "t", columns: [{ field: "flag", badge: true }, { field: "n" }] } }] };
  assert.deepEqual(badgeColumns(page), [{ table: "t", field: "flag" }]);
  // Real dataGrid layout: table under props.data.table, columns a sibling of data.
  const grid = { nodes: [{ kind: "dataGrid", props: { data: { table: "t" }, columns: [{ field: "flag", badge: true }] } }] };
  assert.deepEqual(badgeColumns(grid), [{ table: "t", field: "flag" }]);
  const red = intDefaultZeroColumns("CREATE TABLE t (id TEXT, flag INTEGER NOT NULL DEFAULT 0);");
  assert.equal(checkBadgeColumns("p.page.json", page, red).length, 1);
  assert.equal(checkBadgeColumns("p.page.json", page, intDefaultZeroColumns("CREATE TABLE t (id TEXT); ALTER TABLE t ADD COLUMN flag INTEGER DEFAULT 0;")).length, 1);
  assert.equal(checkBadgeColumns("p.page.json", page, intDefaultZeroColumns("CREATE TABLE t (id TEXT); ALTER TABLE t ADD COLUMN flag INTEGER;")).length, 0);
});

test("public-artefact-hygiene: built-in tailnet pattern plus an uncommitted operator denylist", () => {
  assert.equal(checkHygiene("a.md", "see https://box.corp.ts.net/x", BUILTIN_HYGIENE_PATTERNS).length, 1);
  assert.equal(checkHygiene("a.md", "see https://agents.example.ts.net/x", BUILTIN_HYGIENE_PATTERNS).length, 0);
  const deny = parseDenylist("# comment\nsecret-host\n203\\.0\\.113\\.7");
  assert.equal(checkHygiene("a.md", "ssh secret-host", deny).length, 1);
  assert.equal(checkHygiene("a.md", "addr 203.0.113.7", deny).length, 1);
  assert.equal(checkHygiene("a.md", "the engine host at localhost", deny).length, 0);
});

test("every finding states the rule, why, and the fix", () => {
  const msg = formatFinding({ rule: "no-cancel-activity-true", file: "p.bpmn", line: 3, message: "m" });
  assert.match(msg, /p\.bpmn:3: \[no-cancel-activity-true\]/);
  assert.match(msg, /why: /);
  assert.match(msg, /fix: /);
});

test("no-dotted-agenttask-io: the compiler refuses a dotted target at emission", () => {
  assert.throws(() => assertNotDottedAgentTaskTarget("io.nanobpm.agentTask.branch.create"), /dotted ioMapping target/);
  assert.doesNotThrow(() => assertNotDottedAgentTaskTarget("boundFacts"));
});

test("hygiene denylist: one regex per line, commas inside a regex are preserved", () => {
  const deny = parseDenylist("host[0-9]{1,3}\r\nother");
  assert.equal(deny.length, 2);
  assert.equal(checkHygiene("a.md", "ssh host42", deny).length, 1);
});

test("message-envelope-scalar: a self-closing shape never swallows the next paired shape", () => {
  const bpmn =
    '<nano:shape id="Empty" name="e" /><nano:shape id="Msg" name="m"><nano:extend name="a" type="string" list="true" /></nano:shape>' + catchEvent;
  assert.equal(checkMessageEnvelopeScalar("p.bpmn", bpmn).length, 1);
});

test("badge-not-int-default-0: derived from the FINAL schema — a later nullable rebuild clears it", () => {
  const first = "CREATE TABLE t (id TEXT, flag INTEGER NOT NULL DEFAULT 0);";
  assert.ok(intDefaultZeroColumns(first).has("t.flag"));
  const rebuilt = `${first}\nALTER TABLE t DROP COLUMN flag;\nALTER TABLE t ADD COLUMN flag INTEGER;`;
  assert.ok(!intDefaultZeroColumns(rebuilt).has("t.flag"));
  assert.ok(intDefaultZeroColumns("CREATE TABLE u (n INTEGER DEFAULT (0));").has("u.n"));
});

test("no-test-retries driver: the released-gateway suite is scanned too", () => {
  assert.ok(isTestFile("e2e/gateway/boot.gateway.ts"));
  assert.ok(isTestFile("app/x.test.ts") && isTestFile("e2e/y.e2e.ts"));
  assert.ok(!isTestFile("app/x.ts"));
});

test("hygiene denylist: an operator match is redacted (file, line, rule only); built-in still prints", () => {
  const [f] = checkHygiene("a.md", "x\nssh secret-host now", parseDenylist("other\nsecret-host"));
  assert.equal(f.line, 2);
  assert.match(f.message, /denylist#2/);
  assert.doesNotMatch(formatFinding(f), /secret-host/);
  assert.match(checkHygiene("a.md", "box.corp.ts.net", BUILTIN_HYGIENE_PATTERNS)[0].message, /box\.corp\.ts\.net/);
});

test("hygiene denylist: an invalid regex never throws and is reported by position only", () => {
  const rules = parseDenylist("ok\nsecret(host");
  assert.equal(rules[1].re, null);
  const found = invalidDenylistFindings(rules);
  assert.equal(found.length, 1);
  assert.match(found[0].message, /denylist#2/);
  assert.doesNotMatch(formatFinding(found[0]), /secret/);
});

test("hygiene denylist: absence is detected (built-in-only notice), never a failure", () => {
  assert.equal(hasOperatorDenylist({}), false);
  assert.equal(hasOperatorDenylist({ NWF_HYGIENE_DENYLIST: "# only a comment" }), false);
  assert.equal(hasOperatorDenylist({ NWF_HYGIENE_DENYLIST: "x" }), true);
});
