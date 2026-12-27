// Tests for the `human` delivery-graph node (ADR 0005, slice S3): form resolution (specific-else-
// generic + gated agent-router), typed-emit binding, and the #289 late-binding surfaces. Pure logic
// (no engine), plus a structural + cross-layer guard tying the committed BPMN body / `.form` files to
// the completer allowlist and the inbox read-model so the two can't silently diverge.

import { test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import type { DeliveryFact } from "../nano-generated/api-io.d.ts";
import {
  decodeLivePrompt,
  needsLiveDeliveryPrompt,
  bindHumanEmits,
  DELIVERY_HUMAN_ELEMENT,
  deliveryHumanContextQuestion,
  deliveryHumanContextUrl,
  deriveHumanCategory,
  firstHttpUrl,
  GENERIC_HUMAN_FORM,
  HUMAN_ACK_FORM,
  HUMAN_PUBLISH_FORM,
  humanEmitBind,
  needsAgentFormRouter,
  normalizeEmits,
  renderHumanEmitBrief,
  resolveHumanForm,
  resolveDeliveryHumanTask,
} from "./deliveryHuman.ts";
import { redactFreeText } from "./deliveryGraphCompiler.ts";
import { ESCALATION_TASK_ELEMENTS } from "./agentCompletion.ts";
import { USER_TASK_KIND_LABELS } from "./userTasks.ts";

const artifact = (name = "resolvedArtifact"): DeliveryFact => ({ name, type: "artifact" });
const version = (name = "publishedVersion"): DeliveryFact => ({ name, type: "version" });
const str = (name: string): DeliveryFact => ({ name, type: "string" });

// ── Form resolution: explicit → category → generic → agent-router ──────────────────────────────

test("resolveHumanForm: an explicit formKey always wins, even over a category match", () => {
  const r = resolveHumanForm({ emits: [artifact()], human: { formKey: "my-bespoke-form" } });
  assertEquals(r.source, "explicit");
  assertEquals(r.formKey, "my-bespoke-form");
  assertEquals(r.category, null);
});

test("resolveHumanForm: a blank/whitespace explicit formKey does not count as explicit", () => {
  const r = resolveHumanForm({ emits: [], human: { formKey: "   " } });
  assertEquals(r.source, "category");
  assertEquals(r.formKey, HUMAN_ACK_FORM);
});

test("resolveHumanForm: no emits selects the ack (click-done) category form", () => {
  const r = resolveHumanForm({ emits: [], human: {} });
  assertEquals(r.source, "category");
  assertEquals(r.category, "ack");
  assertEquals(r.formKey, HUMAN_ACK_FORM);
});

test("resolveHumanForm: a single artifact emit selects the publish category form", () => {
  const r = resolveHumanForm({ emits: [artifact()], human: {} });
  assertEquals(r.source, "category");
  assertEquals(r.category, "publish");
  assertEquals(r.formKey, HUMAN_PUBLISH_FORM);
});

test("resolveHumanForm: a single bare-version emit falls through to the generic form", () => {
  // The publish form captures a pkg@version `resolvedArtifact`, which fails `version` validation in
  // bindHumanEmits — so a lone `version` must use the generic single-value form, not publish.
  const r = resolveHumanForm({ emits: [version()], human: {} });
  assertEquals(r.source, "generic");
  assertEquals(r.formKey, GENERIC_HUMAN_FORM);
  assertEquals(r.category, null);
});

test("resolveHumanForm: a single non-artifact scalar emit falls through to the generic form", () => {
  const r = resolveHumanForm({ emits: [str("approvalNote")], human: {} });
  assertEquals(r.source, "generic");
  assertEquals(r.formKey, GENERIC_HUMAN_FORM);
  assertEquals(r.category, null);
});

test("regression: a single version resolves to a form whose capture key binds against `version`", () => {
  // Guards the class: the resolved form's canonical capture key must produce a value that coerces
  // against the emitted fact's type. The publish form captures `resolvedArtifact` (pkg@version),
  // which FAILS `version` coercion — so a lone version must route to the generic `value` form.
  const emit = version("publishedVersion");
  const r = resolveHumanForm({ emits: [emit], human: {} });
  assertEquals(r.formKey, GENERIC_HUMAN_FORM);
  // Generic form's `value` capture binds cleanly against the version fact.
  assertEquals(bindHumanEmits([emit], { value: "1.4.0" }).errors, []);
  // Whereas the publish form's `resolvedArtifact` (a pkg@version) would NOT — the mismatch avoided.
  assert(
    bindHumanEmits([emit], { resolvedArtifact: "@nanobpm/urban@0.54.0" }).errors.length > 0,
    "a pkg@version resolvedArtifact must not satisfy a bare-version emit",
  );
});

test("resolveHumanForm: two-plus heterogeneous emits with no form gate the agent-router (null form)", () => {
  const node = { emits: [artifact(), str("changelog")], human: {} };
  const r = resolveHumanForm(node);
  assertEquals(r.source, "agent-router");
  assertEquals(r.formKey, null);
  assert(needsAgentFormRouter(node), "needsAgentFormRouter must agree the router fires");
});

test("resolveHumanForm: an explicit form suppresses the agent-router even with many emits", () => {
  const node = { emits: [artifact(), str("changelog"), version("v")], human: { formKey: "multi" } };
  assertEquals(resolveHumanForm(node).source, "explicit");
  assert(!needsAgentFormRouter(node), "an explicit form must pre-empt the router");
});

test("deriveHumanCategory: ack for empty, publish for one artifact, null for a lone version/scalar", () => {
  assertEquals(deriveHumanCategory([]), "ack");
  assertEquals(deriveHumanCategory([artifact()]), "publish");
  // A lone bare `version` is NOT publish — the publish form captures a pkg@version resolvedArtifact,
  // which fails `version` coercion; it falls through to the generic single-value form.
  assertEquals(deriveHumanCategory([version()]), null);
  assertEquals(deriveHumanCategory([str("x")]), null);
  assertEquals(deriveHumanCategory([artifact(), version()]), null);
});

test("normalizeEmits: drops malformed declarations (non-record, blank name, unknown type)", () => {
  const emits = [
    artifact("good"),
    { name: "", type: "string" },
    { name: "bad", type: "nope" },
    "junk",
    { type: "string" },
  ] as unknown as DeliveryFact[];
  const out = normalizeEmits({ emits });
  assertEquals(out.length, 1);
  assertEquals(out[0].name, "good");
});

test("normalizeEmits: drops names the S0 validator would reject (dotted/non-identifier, over-long, duplicate)", () => {
  const emits = [
    str("good"),
    { name: "dotted.name", type: "string" }, // fails FACT_NAME_PATTERN (would make <nodeId>.<fact> ambiguous)
    { name: "1leading", type: "string" }, // leading digit — not a bare identifier
    { name: "has space", type: "string" }, // whitespace — not an identifier
    { name: `${"x".repeat(129)}`, type: "string" }, // exceeds FACT_NAME_MAX_LENGTH (128)
    { name: "good", type: "version" }, // duplicate name — first (string) wins, this is dropped
  ] as unknown as DeliveryFact[];
  const out = normalizeEmits({ emits });
  assertEquals(out.length, 1);
  assertEquals(out[0].name, "good");
  assertEquals(out[0].type, "string");
});

test("normalizeEmits: a name at exactly the 128-char cap is kept", () => {
  const emits = [{ name: "x".repeat(128), type: "string" }] as unknown as DeliveryFact[];
  const out = normalizeEmits({ emits });
  assertEquals(out.length, 1);
});

// ── Typed emit binding ─────────────────────────────────────────────────────────────────────────

test("bindHumanEmits: a no-emit node yields no facts and no errors regardless of captured form", () => {
  const r = bindHumanEmits([], { note: "did it", value: "ignored" });
  assertEquals(r.facts.length, 0);
  assertEquals(r.errors.length, 0);
});

test("bindHumanEmits: a single artifact binds from the canonical resolvedArtifact capture key", () => {
  const r = bindHumanEmits([artifact()], { resolvedArtifact: "@nanobpm/urban@0.54.0", note: "n" });
  assertEquals(r.errors, []);
  assertEquals(r.facts.length, 1);
  assertEquals(r.facts[0].value, "@nanobpm/urban@0.54.0");
  assertEquals(r.facts[0].type, "artifact");
});

test("bindHumanEmits: a single scalar binds from the generic form's `value` capture key", () => {
  const r = bindHumanEmits([str("approvalNote")], { value: "ship it" });
  assertEquals(r.errors, []);
  assertEquals(r.facts[0].value, "ship it");
});

test("bindHumanEmits: a fact keyed by its own name wins over the canonical fallback", () => {
  const r = bindHumanEmits([version("publishedVersion")], { publishedVersion: "1.4.0", value: "9.9.9" });
  assertEquals(r.facts[0].value, "1.4.0");
});

test("bindHumanEmits: multi-emit binds each fact by its own name (no canonical fallback)", () => {
  const emits = [artifact("art"), str("changelog")];
  const r = bindHumanEmits(emits, { art: "@a/b@1.0.0", changelog: "notes" });
  assertEquals(r.errors, []);
  assertEquals(r.facts.length, 2);
});

test("bindHumanEmits: a missing declared fact is a path-qualified error", () => {
  const r = bindHumanEmits([artifact("art")], { note: "n" });
  assertEquals(r.facts.length, 0);
  assertEquals(r.errors.length, 1);
  assertStringIncludes(r.errors[0], "emits.art");
});

test("bindHumanEmits: an ill-typed artifact/version/url/number/boolean each errors", () => {
  assertStringIncludes(bindHumanEmits([artifact("a")], { a: "no-at-sign" }).errors[0], "pkg@version");
  assertStringIncludes(bindHumanEmits([version("v")], { v: "not a version" }).errors[0], "version");
  assertStringIncludes(bindHumanEmits([{ name: "u", type: "url" }], { u: "not a url" }).errors[0], "URL");
  assertStringIncludes(bindHumanEmits([{ name: "n", type: "number" }], { n: "abc" }).errors[0], "number");
  assertStringIncludes(bindHumanEmits([{ name: "b", type: "boolean" }], { b: "maybe" }).errors[0], "boolean");
});

test("bindHumanEmits: an artifact with an ill-formed version segment errors", () => {
  // A well-formed `pkg@version` shape but a version segment that is not a valid version must reject —
  // the version segment validates the same way a bare `version` fact does (#263, shared VERSION_PATTERN).
  assertStringIncludes(
    bindHumanEmits([artifact("a")], { a: "@nanobpm/urban@not-a-version" }).errors[0],
    "pkg@version",
  );
  assertEquals(bindHumanEmits([artifact("a")], { a: "@nanobpm/urban@not-a-version" }).facts.length, 0);
  // A valid digit-led (optionally `v`-prefixed) version segment still passes.
  assertEquals(bindHumanEmits([artifact("a")], { a: "@nanobpm/urban@0.54.0" }).facts[0].value, "@nanobpm/urban@0.54.0");
  assertEquals(bindHumanEmits([artifact("a")], { a: "pkg@v2.0.0-rc.1" }).facts[0].value, "pkg@v2.0.0-rc.1");
});

test("bindHumanEmits: number/boolean/url coerce to canonical string serialisations", () => {
  assertEquals(bindHumanEmits([{ name: "n", type: "number" }], { n: "42" }).facts[0].value, "42");
  assertEquals(bindHumanEmits([{ name: "b", type: "boolean" }], { b: true }).facts[0].value, "true");
  // A string boolean is trimmed before validating (like version/artifact/url), so a generic textfield
  // capture with surrounding whitespace still binds to the canonical serialisation.
  assertEquals(bindHumanEmits([{ name: "b", type: "boolean" }], { b: " true " }).facts[0].value, "true");
  assertEquals(bindHumanEmits([{ name: "b", type: "boolean" }], { b: "false " }).facts[0].value, "false");
  assertEquals(
    bindHumanEmits([{ name: "u", type: "url" }], { u: "https://x.test/p" }).facts[0].value,
    "https://x.test/p",
  );
  // A string fact is trimmed before returning (like version/artifact/url), so the canonical
  // serialisation does not depend on incidental surrounding whitespace.
  assertEquals(bindHumanEmits([{ name: "s", type: "string" }], { s: " foo " }).facts[0].value, "foo");
});

// ── Late-binding surfaces (#289) ─────────────────────────────────────────────────────────────────

test("humanEmitBind: builds a `<nodeId>.<fact>` qualified bind map (empty for a no-emit node)", () => {
  const { facts } = bindHumanEmits([artifact("resolvedArtifact")], { resolvedArtifact: "@a/b@1.0.0" });
  assertEquals(humanEmitBind("manual-publish", facts), { "manual-publish.resolvedArtifact": "@a/b@1.0.0" });
  assertEquals(humanEmitBind("x", []), {});
});

test("renderHumanEmitBrief: empty for no facts; pins each name→value otherwise", () => {
  assertEquals(renderHumanEmitBrief([]), "");
  const { facts } = bindHumanEmits([artifact("resolvedArtifact")], { resolvedArtifact: "@nanobpm/urban@0.54.0" });
  const brief = renderHumanEmitBrief(facts);
  assertStringIncludes(brief, "Human-emitted facts");
  assertStringIncludes(brief, "`resolvedArtifact` (artifact) → `@nanobpm/urban@0.54.0`");
});

test("renderHumanEmitBrief: neutralises backticks/newlines in a value so the inline-code span can't break or inject", () => {
  const { facts } = bindHumanEmits([str("note")], { note: "a`b\nc" });
  const brief = renderHumanEmitBrief(facts);
  assertStringIncludes(brief, "`note` (string) → `a'b c`");
  assert(!brief.includes("a`b"), "raw backtick must not survive into the inline-code span");
});

// ── Cross-layer / structural guards ──────────────────────────────────────────────────────────────

const bpmn = readFileSync("resources/processes/delivery-human.bpmn", "utf8");
const flat = bpmn.replace(/\s+/g, " ");

test("BPMN: the human node is a native SLA-bounded userTask backed by the generic form", () => {
  const task = flat.match(
    new RegExp(`<bpmn:userTask\\b[^>]*\\bid="${DELIVERY_HUMAN_ELEMENT}"[\\s\\S]*?</bpmn:userTask>`),
  );
  assert(task, `${DELIVERY_HUMAN_ELEMENT} must be a <bpmn:userTask>`);
  assertStringIncludes(task![0], "<zeebe:userTask", "must be a native (Zeebe) user task");
  assertStringIncludes(task![0], `formId="${GENERIC_HUMAN_FORM}"`, "must attach the generic typed-emit form");
  assertStringIncludes(task![0], "candidateGroups=", "must carry a candidate group");
  assertStringIncludes(task![0], "else [&#34;operators&#34;]", "must surface to operators by default (issue #1189)");
  // The interrupting SLA boundary timer bounds the node — it nags/times out, never silently wedges.
  const boundary = flat.match(
    new RegExp(`<bpmn:boundaryEvent\\b[^>]*\\battachedToRef="${DELIVERY_HUMAN_ELEMENT}"[\\s\\S]*?</bpmn:boundaryEvent>`),
  );
  assert(boundary, "an SLA boundary timer must be attached to the human task");
  assertStringIncludes(boundary![0], "=escalationSlaTimeout", "the SLA reuses the escalation timeout var");
  assertStringIncludes(boundary![0], "<bpmn:timerEventDefinition", "the SLA arm must be a timer");
});

test("BPMN: humanOutcome is set on BOTH the completion and the SLA-timeout path", () => {
  // Symmetry with readiness-gate.bpmn's `gateOutcome`: a caller reading process variables must be
  // able to distinguish a completed human step from one the SLA timer escalated. The userTask sets
  // "completed" on the normal path; the timeout end event must set "escalated" — otherwise the
  // escalation path ends with humanOutcome unset and the two outcomes are indistinguishable.
  assertStringIncludes(
    flat,
    '<zeebe:output source="=&#34;completed&#34;" target="humanOutcome" />',
    "the completion path must set humanOutcome=completed",
  );
  // Issue #1916: the cell sets each outcome on an intermediate throw event ahead of its end event (the
  // shared task itself carries no output mapping, so the caller reads the raw captured controls).
  const escalated = flat.match(/<bpmn:intermediateThrowEvent\b[^>]*\bid="mark-escalated"[\s\S]*?<\/bpmn:intermediateThrowEvent>/);
  assert(escalated, "the SLA-timeout path's mark-escalated event must exist");
  assertStringIncludes(escalated![0], '<zeebe:output source="=&#34;escalated&#34;" target="humanOutcome" />', "the SLA-timeout path must set humanOutcome=escalated");
  assertStringIncludes(flat, 'sourceRef="be_delivery_human_sla" targetRef="mark-escalated"', "the SLA boundary routes to mark-escalated");
});

test("drift guard: the human element is completer-answerable and surfaces on the inbox", () => {
  // The canonical completer refuses any user task outside ESCALATION_TASK_ELEMENTS, so a model that
  // parks on delivery-human-task while the code doesn't accept it would deploy but be unanswerable
  // (by human OR agent, ADR 0046) — the silent-drift failure this guard closes.
  assert(
    ESCALATION_TASK_ELEMENTS.has(DELIVERY_HUMAN_ELEMENT),
    "ESCALATION_TASK_ELEMENTS must accept the delivery human node",
  );
  // And it must carry an inbox label, or the parked task is invisible on the Tasks cockpit.
  assert(
    typeof USER_TASK_KIND_LABELS[DELIVERY_HUMAN_ELEMENT] === "string",
    "USER_TASK_KIND_LABELS must label the delivery human node",
  );
});

// ── issue #772: Tasks-inbox "Decision context" for a parked delivery-graph human node ─────────────

test("deliveryHumanContextQuestion: derives the node instruction from human_labels (base + __esc twin)", () => {
  const labels = { "delivery-human-task__n7": "Run the manual OTP publish for @nanobpm/urban" };
  // The parked base task looks up its own id.
  assertEquals(
    deliveryHumanContextQuestion(labels, "delivery-human-task__n7"),
    "Run the manual OTP publish for @nanobpm/urban",
  );
  // The bounded-timeout escalation twin parks on `…__esc`; strip it to find the same stamped label.
  assertEquals(
    deliveryHumanContextQuestion(labels, "delivery-human-task__n7__esc"),
    "Run the manual OTP publish for @nanobpm/urban",
  );
});

test("firstHttpUrl: extracts the first http(s) URL and trims trailing prose punctuation (#813)", () => {
  assertEquals(firstHttpUrl("see https://github.com/o/r/pull/5 for details"), "https://github.com/o/r/pull/5");
  // Trailing sentence punctuation / closing bracket is stripped so the link resolves.
  assertEquals(firstHttpUrl("Review the PR (https://github.com/o/r/pull/5)."), "https://github.com/o/r/pull/5");
  assertEquals(firstHttpUrl("http://example.test/a,"), "http://example.test/a");
  // A balanced closing bracket is part of the URL and preserved (not truncated into a broken link).
  assertEquals(
    firstHttpUrl("see https://en.wikipedia.org/wiki/Nano_(technology) here"),
    "https://en.wikipedia.org/wiki/Nano_(technology)",
  );
  // A balanced bracket followed by prose punctuation: strip only the punctuation, keep the pair.
  assertEquals(
    firstHttpUrl("ref https://en.wikipedia.org/wiki/Nano_(technology)."),
    "https://en.wikipedia.org/wiki/Nano_(technology)",
  );
  // An UNBALANCED wrapping bracket is prose and still stripped.
  assertEquals(firstHttpUrl("(https://github.com/o/r/pull/9)"), "https://github.com/o/r/pull/9");
  // Multiple/nested UNBALANCED trailing closers + prose punctuation are all peeled off in one linear
  // pass (guards the O(n) trim refactor — #813 review), while an inner balanced pair is preserved.
  assertEquals(
    firstHttpUrl("(see [https://en.wikipedia.org/wiki/Nano_(technology)])."),
    "https://en.wikipedia.org/wiki/Nano_(technology)",
  );
  assertEquals(firstHttpUrl("look: {[(https://example.test/a)]}"), "https://example.test/a");
  // An apostrophe is a valid URL sub-delimiter and preserved WITHIN the URL (not truncated at it)…
  assertEquals(
    firstHttpUrl("see https://en.wikipedia.org/wiki/It's_a_Wonderful_Life here"),
    "https://en.wikipedia.org/wiki/It's_a_Wonderful_Life",
  );
  // …while a TRAILING apostrophe (a prose quote closer) is still trimmed.
  assertEquals(firstHttpUrl("the link 'https://example.test/a' works"), "https://example.test/a");
  // Scheme match is case-insensitive (RFC 3986 schemes are case-insensitive).
  assertEquals(firstHttpUrl("see HTTPS://github.com/o/r/pull/5 now"), "HTTPS://github.com/o/r/pull/5");
  assertEquals(firstHttpUrl("Http://example.test/b"), "Http://example.test/b");
  // First wins when several are present.
  assertEquals(firstHttpUrl("a https://one.test b https://two.test"), "https://one.test");
  // No URL / non-string → null (preserves today's linkless behaviour).
  assertEquals(firstHttpUrl("merge the PR opened by adopt-console"), null);
  assertEquals(firstHttpUrl(undefined), null);
});

test("deliveryHumanContextUrl: lifts a prompt-embedded URL onto the task link (base + __esc twin), else null (#813)", () => {
  const labels = {
    "delivery-human-task__n7": "Review the adopt PR at https://github.com/nanobpm/nano-ide/pull/42 and merge it.",
    "delivery-human-task__n8": "Confirm CI is green, then merge — no link here.",
  };
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__n7"), "https://github.com/nanobpm/nano-ide/pull/42");
  // The bounded-timeout twin resolves the same node instruction.
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__n7__esc"), "https://github.com/nanobpm/nano-ide/pull/42");
  // A node whose instruction names no URL yields null (the linkless default).
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__n8"), null);
  assertEquals(deliveryHumanContextUrl(undefined, "delivery-human-task__n1"), null);
});

test("deliveryHumanContextUrl: declines to link a redaction-altered URL, links a credential-free one (#814)", () => {
  // The stored `human_labels` are display-REDACTED via the SAME `redactFreeText` `buildHumanLabels` uses,
  // so build the labels through it to mirror production exactly.
  const withQuery = redactFreeText("Review the checks tab at https://example.test/o/r/pull/5?tab=checks now");
  const withCred = redactFreeText("Open https://user:pass@example.test/o/r/pull/5 to review");
  const withFragment = redactFreeText("Jump to https://example.test/o/r/pull/5#files section");
  const clean = redactFreeText("Review the PR at https://example.test/o/r/pull/5 and merge it");
  const labels = {
    "delivery-human-task__q": withQuery,
    "delivery-human-task__c": withCred,
    "delivery-human-task__f": withFragment,
    "delivery-human-task__ok": clean,
  };
  // A redacted query/userinfo/fragment would publish a DIFFERENT, broken link → decline (null).
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__q"), null);
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__c"), null);
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__f"), null);
  // A credential-free URL is untouched by redaction and links faithfully.
  assertEquals(deliveryHumanContextUrl(labels, "delivery-human-task__ok"), "https://example.test/o/r/pull/5");
});

test("deliveryHumanContextQuestion: falls back to a static message when no label is stored", () => {  // A parked human step must never render a blank Decision context — an untracked/absent label still
  // yields actionable guidance rather than null (which would leave the panel empty, issue #772).
  assertEquals(
    deliveryHumanContextQuestion({}, "delivery-human-task__n1"),
    "A scheduled delivery-graph step is waiting to be completed.",
  );
  assertEquals(
    deliveryHumanContextQuestion(undefined, "delivery-human-task__n1"),
    "A scheduled delivery-graph step is waiting to be completed.",
  );
});

test("deliveryHumanContextQuestion: a non-human node's escalation twin (no stored label) gets the node-NEUTRAL fallback, not a 'human step' claim", () => {
  // `isDeliveryHumanElement` also matches the `__esc`/`__contract` escalation twins that bounded
  // `agent`/`wait`/`connector` nodes schedule; those carry NO stored human label. The fallback must
  // not mislabel them as a "human step" (issue #772 review, comment on service.ts contextFor arm).
  const humanLabels = { "delivery-human-task__n7": "Run the manual OTP publish" };
  assertEquals(
    deliveryHumanContextQuestion(humanLabels, "delivery-human-task__agent5__esc"),
    "A scheduled delivery-graph step is waiting to be completed.",
  );
  assertEquals(
    deliveryHumanContextQuestion(humanLabels, "delivery-human-task__agent5__contract"),
    "A scheduled delivery-graph step is waiting to be completed.",
  );
  // A real human node's own `__esc` timeout twin still resolves the base label.
  assertEquals(
    deliveryHumanContextQuestion(humanLabels, "delivery-human-task__n7__esc"),
    "Run the manual OTP publish",
  );
});

test("deliveryHumanContextQuestion: a human node whose id itself ends in __esc resolves its EXACT label, not a sibling's", () => {
  // Node ids may legitimately end in `__esc` (`deliveryGraph.ts` NODE_ID_PATTERN), so such a node is
  // stamped under the exact key `delivery-human-task__<id>` (…__esc). The exact lookup must win over
  // the `__esc`-stripped base, otherwise a sibling `n7` node's label would shadow real node `n7__esc`.
  const labels = {
    "delivery-human-task__n7": "Sibling n7 label",
    "delivery-human-task__n7__esc": "The real n7__esc node label",
  };
  assertEquals(
    deliveryHumanContextQuestion(labels, "delivery-human-task__n7__esc"),
    "The real n7__esc node label",
  );
});

// ── issue #772: the generic form must be static / input-only on the Tasks surface ─────────────────

const genericForm = readFileSync("resources/forms/delivery-human-generic.form", "utf8");

test("form-structure guard: delivery-human-generic.form uses node-neutral wording", () => {
  // This shared form serves scheduled `human` nodes (the standalone `delivery-human.bpmn` and the
  // compiler's `human` body). The bounded service-node escalation tasks (`__esc`/`__contract`) moved to
  // their own `delivery-escalation.form` when the retry-node Resolution select landed — the select has
  // no meaning on a plain human step, so it must not leak back onto this shared form.
  assert(
    !/scheduled human step/i.test(genericForm),
    "the shared generic form must use node-neutral wording",
  );
});

test("form-structure guard: delivery-human-generic.form carries NO retry `decision` select (that lives on delivery-escalation.form)", () => {
  // Regression guard (PR #863 adversarial review): the retry-node Resolution select was first added to
  // THIS shared form, where it also rendered on plain scheduled human steps and wait-gate escalations —
  // neither has retry semantics nor reads `decision`, so an operator could pick "Retry this step" and
  // have it silently ignored. The select lives only on the service-escalation form now.
  const parsed = JSON.parse(genericForm) as { components: { key?: string }[] };
  assert(
    !parsed.components.some((c) => c.key === "decision"),
    "the retry `decision` select belongs on delivery-escalation.form, not the shared human form",
  );
});

test("form-structure guard: delivery-human-generic.form carries no {{…}} tokens", () => {
  // The Tasks surface (`engineForm`) seeds NO form variables, so any `{{token}}` renders literally and
  // any data-dependent `conditional` mis-fires. Deploy-time `{{token}}` templating is removed too, so
  // such a token could never resolve. Assert the surface stays context-free-safe (issue #772).
  assert(!genericForm.includes("{{"), "the generic delivery-human form must not carry {{…}} tokens");
});

test("form-structure guard: delivery-human-generic.form has no data-dependent conditional and an OPTIONAL value", () => {
  const parsed = JSON.parse(genericForm) as {
    components: { key?: string; conditional?: unknown; validate?: { required?: boolean } }[];
  };
  // No component may gate on form data — those blurbs render contradictorily against empty data.
  for (const c of parsed.components) {
    assert(c.conditional === undefined, "no component may carry a data-dependent conditional");
  }
  // `value` must be OPTIONAL — a no-emit ("click done") node completes without entering a value. This
  // S3 generic surface deploys a single static default form and cannot know per-node whether a fact is
  // required, so it must not client-require `value`; per-node typed-emit binding is the S4 form-
  // selection path's job (`bindHumanEmits`), not a client-required field on this generic surface.
  const value = parsed.components.find((c) => c.key === "value");
  assert(value, "the generic form must keep a single `value` field");
  assert(value!.validate?.required !== true, "`value` must be optional on this surface");
});

test("form-structure guard: delivery-human-generic.form has no task-variable-dependent readonly input", () => {
  // The Tasks surface (`engineForm`) seeds NO task-local variables, so a readonly INPUT component
  // (e.g. the old `prompt` textarea) renders permanently blank — a confusing empty "Now do this".
  // The instruction reaches the operator through the read-model Decision context column instead, so
  // the surface must carry no keyed readonly control; a static keyless `text` block may point to it.
  const parsed = JSON.parse(genericForm) as {
    components: { type?: string; key?: string; readonly?: boolean }[];
  };
  for (const c of parsed.components) {
    assert(
      !(c.readonly === true && typeof c.key === "string"),
      `keyed readonly input '${c.key}' renders blank on the variable-free Tasks surface`,
    );
  }
  assert(
    !parsed.components.some((c) => c.key === "prompt"),
    "the never-seeded readonly `prompt` control must not reappear on the Tasks surface",
  );
});

// ── 171774: agent/connector escalation twins surface their LIVE compiler prompt ─────────────────────

test("needsLiveDeliveryPrompt: an unlabeled __esc/__contract twin reads its live prompt; human nodes keep their label", () => {
  assert(needsLiveDeliveryPrompt({}, "delivery-human-task__n1__contract"), "agent contract twin");
  assert(needsLiveDeliveryPrompt(undefined, "delivery-human-task__n12__esc"), "agent timeout twin");
  assert(!needsLiveDeliveryPrompt({ "delivery-human-task__n3": "Approve" }, "delivery-human-task__n3__esc"), "human node __esc twin keeps its label");
  assert(!needsLiveDeliveryPrompt({}, "delivery-human-task__n3"), "a human node itself is never a twin");
});

test("decodeLivePrompt: decodes the engine's JSON-encoded string; null for missing, non-string, or truncated", () => {
  assertEquals(decodeLivePrompt({ value: JSON.stringify("Node i10 blocked. Agent report: no repo."), isTruncated: false }), "Node i10 blocked. Agent report: no repo.");
  assertEquals(decodeLivePrompt(undefined), null);
  assertEquals(decodeLivePrompt({ value: "42" }), null);
  assertEquals(decodeLivePrompt({ value: JSON.stringify("partial…"), isTruncated: true }), null, "never show a clipped prompt as whole");
  assertEquals(decodeLivePrompt({ value: "{not json" }), null);
});

test("decodeLivePrompt: redacts an embedded credential before the prompt is persisted as user_tasks.question (issue #863 review)", () => {
  // The compiler embeds agent-controlled summary/question/error/transcriptUrl into the escalation
  // prompt; an agent report can carry a token-bearing URL or credential. The static human_labels path
  // is redacted via redactFreeText (issue #778) — the live-prompt path must redact the same way.
  const withUserinfo = decodeLivePrompt({ value: JSON.stringify("Agent report: failed pushing to https://user:secret-token@github.com/org/repo.git — see log.") });
  assert(withUserinfo !== null);
  assert(!withUserinfo.includes("secret-token"), `credential must not survive: ${withUserinfo}`);
  assertStringIncludes(withUserinfo, "//***@");

  const withQueryToken = decodeLivePrompt({ value: JSON.stringify("Transcript: https://logs.example.com/t?sig=secret123") });
  assert(withQueryToken !== null);
  assert(!withQueryToken.includes("secret123"), `query credential must not survive: ${withQueryToken}`);

  // A credential-free prompt is untouched (redaction is a no-op on ordinary prose).
  assertEquals(decodeLivePrompt({ value: JSON.stringify("Node i10 blocked. Agent report: no repo.") }), "Node i10 blocked. Agent report: no repo.");
});

test("deliveryHumanContextQuestion: a live prompt replaces the static fallback but never a human label", () => {
  assertEquals(deliveryHumanContextQuestion({}, "delivery-human-task__n1__contract", "Node a blocked."), "Node a blocked.");
  assertEquals(deliveryHumanContextQuestion({ "delivery-human-task__n3": "Approve" }, "delivery-human-task__n3__esc", "nag"), "Approve");
  assertStringIncludes(deliveryHumanContextQuestion({}, "delivery-human-task__n1__contract", null), "waiting to be completed");
});

// ── resolveDeliveryHumanTask (issue #1916) ──────────────────────────────────────────────────────
function lookupEngine(vars: Record<string, Record<string, string>>, parents: Record<string, string | undefined>) {
  const calls: string[] = [];
  return {
    calls,
    engine: {
      searchVariables: async (f: { processInstanceKey?: string; name?: string }) => {
        calls.push(`var:${f.name}`);
        const v = vars[f.processInstanceKey ?? ""]?.[f.name ?? ""];
        return v === undefined ? [] : [{ name: f.name ?? "", value: v }];
      },
      searchProcessInstances: async (f: { processInstanceKeys?: string[] }) => {
        calls.push("instances");
        return (f.processInstanceKeys ?? []).map((k) => ({ processInstanceKey: k, parentProcessInstanceKey: parents[k] }));
      },
    },
  };
}

test("resolveDeliveryHumanTask: a pre-#1916 INLINED per-node task resolves from its id, with no engine read", async () => {
  const { engine, calls } = lookupEngine({}, {});
  const res = await resolveDeliveryHumanTask(engine as never, { elementId: "delivery-human-task__n2", processInstanceKey: "PI-1" });
  assertEquals(res, { ok: true, source: "inlined", nodeTaskId: "delivery-human-task__n2", nodeId: null, callerInstanceKey: "PI-1", formKey: null });
  assertEquals(calls, []);
});

test("resolveDeliveryHumanTask: a shared-cell task resolves from the child's node inputs + its parent", async () => {
  const { engine } = lookupEngine({ C: { nodeElement: '"n3"', nodeId: '"approve"', formKey: '"delivery-human-generic"' } }, { C: "PI-9" });
  const res = await resolveDeliveryHumanTask(engine as never, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: "C" });
  assertEquals(res, { ok: true, source: "cell", nodeTaskId: "delivery-human-task__n3", nodeId: "approve", callerInstanceKey: "PI-9", formKey: "delivery-human-generic" });
});

test("resolveDeliveryHumanTask: no node element or no parent → unresolved (never a guessed node); a non-human id → null", async () => {
  const noNode = lookupEngine({ C: { nodeId: '"approve"' } }, { C: "PI-9" });
  assertEquals((await resolveDeliveryHumanTask(noNode.engine as never, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: "C" }))?.ok, false);
  const noParent = lookupEngine({ C: { nodeElement: '"n3"' } }, {});
  assertEquals((await resolveDeliveryHumanTask(noParent.engine as never, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: "C" }))?.ok, false);
  const hostile = lookupEngine({ C: { nodeElement: '"n3\\"/><x"' } }, { C: "PI-9" });
  assertEquals((await resolveDeliveryHumanTask(hostile.engine as never, { elementId: DELIVERY_HUMAN_ELEMENT, processInstanceKey: "C" }))?.ok, false);
  assertEquals(await resolveDeliveryHumanTask(noNode.engine as never, { elementId: "feature-blocked", processInstanceKey: "C" }), null);
});
