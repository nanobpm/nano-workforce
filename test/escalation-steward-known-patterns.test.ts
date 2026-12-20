// Guards the steward prompt's "Known patterns" section (issue #1636).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const prompt = readFileSync(new URL("../resources/prompts/escalation-steward.md", import.meta.url), "utf8");
const section = prompt.slice(prompt.indexOf("## Known patterns"), prompt.indexOf("## Output contract"));

test("steward prompt has a Known patterns section covering rules 1-8", () => {
	assert.ok(prompt.includes("## Known patterns"));
	for (let i = 1; i <= 8; i++) assert.match(section, new RegExp(`^${i}\\. \\*\\*`, "m"), `rule ${i}`);
});

test("closer-look accept requires a pure 🔵 with zero unresolved threads", () => {
	assert.match(section, /pure 🔵/);
	assert.match(section, /zero unresolved threads/);
	assert.match(section, /Under 🟡 the accept marker is ignored/);
	assert.match(section, /assessmentResume:true/);
});

test("accept marker comments must contain only the marker line", () => {
	assert.match(section, /`nano-assessment: accept <sha>`\s+comment must contain exactly that line and nothing else/);
});

test("prior agent result is read before a conflict retry", () => {
	assert.match(section, /read the\s+prior agent's result first/);
	assert.match(section, /Never answer a conflict retry without reading it/);
	assert.match(section, /missing io\.nanobpm\.agentTask/);
});

test("max-round pattern abstains instead of accepting (unsupported head-verified accept)", () => {
  const sec = prompt.slice(prompt.indexOf('"Not converged after N rounds"'), prompt.indexOf("**Prerequisite question**"));
  assert.match(sec, /abstain/);
  assert.doesNotMatch(sec, /nothing open → accept\./);
});
