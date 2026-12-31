// Authoring guard for the `x-cli` CLI command-projection extension (issue #961, nano-ide#617).
//
// `d8ctl nwf …` projects every `openapi.yaml` operation into a CLI command from its `x-cli`. The
// spec is parsed by the SAME `@nanobpm/urban` walker the runtime uses (`parseSpec` +
// `collectOperations`), which validates `x-cli` (unknown keys, kebab-case words, duplicate command
// paths) and exposes it as `op.cli` — no second parser to drift from it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { assert } from "#test-assert";
import { NAMED_LIST_OPS } from "../test/namedListOps.ts";

const SPEC_PATH = join(dirname(dirname(fileURLToPath(import.meta.url))), "openapi.yaml");
const ops = () => collectOperations(parseSpec(readFileSync(SPEC_PATH, "utf8")));

test("every operation declares x-cli (a deliberate command or an explicit exclude)", () => {
  const missing = ops().filter((op) => op.cli === undefined).map((op) => op.operationId);
  assert(missing.length === 0, `operations without x-cli: ${missing.join(", ")}`);
});

test("every x-mcp-excluded operation is operator-audience or CLI-excluded", () => {
  const leaked = ops()
    .filter((op) => op.mcpExcluded && !(op.cli?.exclude === true || op.cli?.audience === "operator"))
    .map((op) => op.operationId);
  assert(leaked.length === 0, `x-mcp-excluded but CLI-visible to agents: ${leaked.join(", ")}`);
});

test("startBatch and sequenceIssues take their issues as separate arguments (issue #2034)", () => {
  for (const id of ["startBatch", "sequenceIssues"]) {
    const cli = ops().find((o) => o.operationId === id)?.cli;
    assert(cli?.variadic === true && cli.positional.join() === "issues", `${id}: x-cli.positional must be [issues...]`);
  }
});

test("no operation field shadows the CLI's global --dry-run (issue #2034)", () => {
  const spec: IdemSpec = parseSpec(readFileSync(SPEC_PATH, "utf8"));
  const shadowing = Object.values(spec.paths ?? {})
    .flatMap((item) => Object.values(item))
    .filter((op) => {
      const fields = bodyVariants(spec, op.requestBody?.content?.["application/json"]?.schema).flatMap((v) => Object.keys(v.properties ?? {}));
      return [...fields, ...(op.parameters ?? []).map((p) => p.name ?? "")].some((f) => /^dry[-_]?run$/i.test(f));
    })
    .map((op) => op.operationId);
  assert(shadowing.length === 0, `name a server-side preview planOnly, not dryRun: ${shadowing.join(", ")}`);
});

test("the /hooks/* side channels are excluded from the CLI", () => {
  const hooks = ops().filter((op) => op.path.startsWith("/hooks/"));
  assert(hooks.length > 0, "expected /hooks/* operations");
  const exposed = hooks.filter((op) => op.cli?.exclude !== true).map((op) => op.operationId);
  assert(exposed.length === 0, `hook side channels exposed as CLI commands: ${exposed.join(", ")}`);
});

test("dispatchDeliveryGraph is an operator-audience command", () => {
  const op = ops().find((o) => o.operationId === "dispatchDeliveryGraph");
  assert(op?.cli?.audience === "operator", "dispatchDeliveryGraph must be audience: operator");
  assert(op?.cli?.command.join(" ") === "graph dispatch", "dispatchDeliveryGraph command");
});

test("compileAndDispatchDeliveryGraph is an operator-audience command (issue #1061)", () => {
  const op = ops().find((o) => o.operationId === "compileAndDispatchDeliveryGraph");
  assert(op?.cli?.audience === "operator", "compileAndDispatchDeliveryGraph must be audience: operator");
  assert(op?.cli?.command.join(" ") === "graph compile-and-dispatch", "compileAndDispatchDeliveryGraph command");
});

// Issue #970: an unquoted plain YAML scalar containing ` #` is truncated at the `#` (YAML comment),
// silently cutting summaries/descriptions in the served spec. Reject the pattern at the source.
test("openapi.yaml has no unquoted summary/description scalar containing ' #' (issue #970)", () => {
	const offenders = readFileSync(SPEC_PATH, "utf8")
		.split("\n")
		.map((line, i) => ({ line, n: i + 1 }))
		.filter(({ line }) => /^\s+(summary|description): [^"'|>].* #/.test(line));
	assert(
		offenders.length === 0,
		`quote these scalars — YAML treats ' #' as a comment and truncates them: ${offenders.map(({ n, line }) => `${n}: ${line.trim()}`).join("; ")}`,
	);
});

test("openapi.yaml graph compile summary is served in full (issue #970)", () => {
	const spec: { paths?: Record<string, Record<string, { operationId?: string; summary?: string }>> } =
		parseSpec(readFileSync(SPEC_PATH, "utf8"));
	const op = Object.values(spec.paths ?? {})
		.flatMap((item) => Object.values(item))
		.find((o) => o?.operationId === "compileDeliveryGraph");
	assert(
		op?.summary ===
			"Validate + compile a delivery graph and STAGE it for operator review (never dispatches). (ADR 0005 Decision 7 / #460)",
		`compileDeliveryGraph summary truncated: ${op?.summary}`,
	);
});

// Issue #1062 (d8ctl#42): every start door names its idempotency key + the read operation that
// reports its state, so d8ctl can tell "applied / not applied" after an ambiguous network failure.
// Shape agreed in d8ctl#42: `x-idempotency-key: { field, lookup, lookupParam }`.
type IdemOp = {
	operationId?: string;
	"x-idempotency-key"?: { field?: unknown; lookup?: unknown; lookupParam?: unknown };
	parameters?: Array<{ name?: string; in?: string }>;
	requestBody?: { content?: Record<string, { schema?: Schema }> };
};
type IdemSpec = { paths?: Record<string, Record<string, IdemOp>>; components?: { schemas?: Record<string, Schema> } };

/** Expand a request schema into its concrete body variants (`$ref` followed, `oneOf` split, `allOf`
 *  merged), so a selector is checked against EVERY shape a client may send. */
function bodyVariants(spec: IdemSpec, schema: Schema | undefined): Schema[] {
	if (schema === undefined) return [];
	if (schema.$ref !== undefined) {
		const name = schema.$ref.replace("#/components/schemas/", "");
		return bodyVariants(spec, spec.components?.schemas?.[name]);
	}
	if (schema.oneOf !== undefined) return schema.oneOf.flatMap((v) => bodyVariants(spec, v));
	if (schema.allOf !== undefined) {
		const properties: Record<string, Schema> = { ...schema.properties };
		for (const part of schema.allOf) for (const v of bodyVariants(spec, part)) Object.assign(properties, v.properties);
		return [{ properties }];
	}
	return [schema];
}

/** Does the dot-separated `path` resolve to a property in this (single-variant) schema? */
function selectorResolves(spec: IdemSpec, schema: Schema, path: string): boolean {
	const [head, ...rest] = path.split(".");
	const prop = head === undefined ? undefined : schema.properties?.[head];
	if (prop === undefined) return false;
	if (rest.length === 0) return true;
	return bodyVariants(spec, prop).some((v) => selectorResolves(spec, v, rest.join(".")));
}

/** The idempotency-key selectors: one dot-path, or a list of alternatives for a `oneOf` body. */
function selectorsOf(field: unknown): string[] | null {
	const list = Array.isArray(field) ? field : [field];
	if (list.length === 0 || !list.every((f) => typeof f === "string" && f !== "")) return null;
	return list.map(String);
}
const START_DOOR_EXEMPT: Record<string, string> = {
	// Content-addressed staging (re-submit re-stages the same digest, never dispatches): a blind
	// retry is already safe, and the digest is server-derived so no request field carries it.
	sequenceIssues: "stage-only, content-addressed by a server-derived digest",
	// Never dispatches: each request plans afresh against the current issues and code, and an identical
	// plan re-stages the same digest (issue #1291).
	startBatch: "stage-only; each request is a fresh plan, content-addressed by a server-derived digest",
	// Set-idempotent admission (re-submitting the identical set is a no-op) with no single key.
	startEpicSet: "set-idempotent admission with no single request key",
	// Operator-only release gate (#1359): each start deliberately opens a fresh gate run over the
	// current follow-ups, so there is no request key to dedupe on.
	startReleaseGate: "operator-only; each start opens a fresh release-gate run (no request key)",
	// Issue #1731: each entry goes through startFeature, which is idempotent per issue — a blind
	// retry of the batch re-reports `already-active` per entry; there is no single batch key.
	startFeatureBatch: "per-entry idempotent via startFeature; no single batch key",
};
const START_DOORS = (path: string, id: string) =>
	path.startsWith("/actions/start/") || id === "dispatchDeliveryGraph" || id === "compileAndDispatchDeliveryGraph";

test("every start door declares x-idempotency-key resolving to a real lookup operation (issue #1062)", () => {
	const spec: IdemSpec = parseSpec(readFileSync(SPEC_PATH, "utf8"));
	const all = Object.entries(spec.paths ?? {}).flatMap(([path, item]) =>
		Object.values(item).map((op) => ({ path, op })),
	);
	const byId = new Map(all.map(({ op }) => [op.operationId, op]));
	const doors = all.filter(({ path, op }) => op.operationId && START_DOORS(path, op.operationId));
	assert(doors.length >= 6, `expected the start doors, found ${doors.length}`);
	const problems: string[] = [];
	for (const { op } of doors) {
		const id = op.operationId ?? "";
		const ext = op["x-idempotency-key"];
		if (id in START_DOOR_EXEMPT) {
			if (ext !== undefined) problems.push(`${id}: exempt but declares x-idempotency-key`);
			continue;
		}
		if (ext === undefined) {
			problems.push(`${id}: missing x-idempotency-key`);
			continue;
		}
		const selectors = selectorsOf(ext.field);
		if (selectors === null) {
			problems.push(`${id}: field must be a non-empty string or list of strings`);
		} else {
			const variants = bodyVariants(spec, op.requestBody?.content?.["application/json"]?.schema);
			if (variants.length === 0) problems.push(`${id}: no JSON request body to resolve field against`);
			for (const sel of selectors) {
				if (!variants.some((v) => selectorResolves(spec, v, sel))) problems.push(`${id}: field ${sel} is not in the request body`);
			}
			variants.forEach((v, i) => {
				if (!selectors.some((sel) => selectorResolves(spec, v, sel))) {
					problems.push(`${id}: request-body variant ${i} carries none of ${selectors.join(", ")}`);
				}
			});
		}
		const lookup = typeof ext.lookup === "string" ? byId.get(ext.lookup) : undefined;
		if (lookup === undefined) {
			problems.push(`${id}: lookup ${String(ext.lookup)} is not an operationId`);
			continue;
		}
		if (!(lookup.parameters ?? []).some((p) => p.name === ext.lookupParam)) {
			problems.push(`${id}: lookupParam ${String(ext.lookupParam)} is not a parameter of ${String(ext.lookup)}`);
		}
	}
	assert(problems.length === 0, problems.join("; "));
});

// Issue #1062 (d8ctl#44): every list operation carries `x-cli.table.columns` (dotted paths into the
// list item) so `d8ctl nwf … --output table` renders sensible default columns. Each column must
// resolve against the item schema of the 200 response's `items[]`, so a renamed field can't leave a
// dangling column.
type Schema = {
	$ref?: string;
	type?: unknown;
	properties?: Record<string, Schema>;
	items?: Schema;
	oneOf?: Schema[];
	anyOf?: Schema[];
	allOf?: Schema[];
	required?: string[];
	nullable?: boolean;
};
type ListSpec = {
	paths?: Record<string, Record<string, { operationId?: string; responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> }>>;
	components?: { schemas?: Record<string, Schema> };
};

function pathResolves(spec: ListSpec, schema: Schema | undefined, parts: string[]): boolean {
	if (schema === undefined) return false;
	if (schema.$ref !== undefined) return pathResolves(spec, spec.components?.schemas?.[schema.$ref.split("/").pop() ?? ""], parts);
	const alts = [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])];
	if (alts.length > 0) return alts.some((s) => pathResolves(spec, s, parts));
	if (parts.length === 0) return true;
	const [head, ...rest] = parts;
	return pathResolves(spec, schema.properties?.[head ?? ""], rest);
}

test("every list operation declares x-cli table columns that resolve against its items (issue #1062)", () => {
	const spec: ListSpec = parseSpec(readFileSync(SPEC_PATH, "utf8"));
	// The generic `list*` detection PLUS the named list-operation set apiConventions classifies
	// (getLineage, getAgentInstanceHistory, readBlackboard … are lists without a `list` prefix).
	const named = new Set(NAMED_LIST_OPS);
	const lists = ops().filter(
		(op) => (/^list[A-Z]/.test(op.operationId) || named.has(op.operationId)) && op.cli?.exclude !== true,
	);
	for (const id of named) assert(ops().some((op) => op.operationId === id), `named list op ${id} missing from spec`);
	assert(lists.length >= 10, `expected the list operations, found ${lists.length}`);
	const problems: string[] = [];
	for (const op of lists) {
		const columns = op.cli?.table?.columns ?? [];
		if (columns.length === 0) {
			problems.push(`${op.operationId}: no x-cli.table.columns`);
			continue;
		}
		const raw = spec.paths?.[op.path]?.[op.method.toLowerCase()];
		const body = raw?.responses?.["200"]?.content?.["application/json"]?.schema;
		const itemsOf = (s: Schema | undefined): Schema[] => {
			if (s === undefined) return [];
			if (s.$ref !== undefined) return itemsOf(spec.components?.schemas?.[s.$ref.split("/").pop() ?? ""]);
			const alts = s.oneOf ?? s.anyOf;
			if (alts !== undefined) return alts.flatMap(itemsOf);
			const items = s.properties?.items?.items;
			return items === undefined ? [] : [items];
		};
		const item = { oneOf: itemsOf(body) };
		for (const c of columns) {
			if (!pathResolves(spec, item, c.path.split("."))) problems.push(`${op.operationId}: column "${c.path}" not in item schema`);
		}
	}
	assert(problems.length === 0, problems.join("; "));
});

test("listActivePrs table columns identify every row kind (pr, delivery, parked, feature/epic)", () => {
	const spec: ListSpec = parseSpec(readFileSync(SPEC_PATH, "utf8"));
	const op = ops().find((o) => o.operationId === "listActivePrs");
	const columns = new Set((op?.cli?.table?.columns ?? []).map((c) => c.path));
	const IDENTIFIERS = ["prKey", "runKey", "subjectKey", "processInstanceKey"];
	const variants = spec.components?.schemas?.ActivePrList?.properties?.items?.items?.oneOf ?? [];
	assert(variants.length === 4, `expected 4 item variants, found ${variants.length}`);
	const problems: string[] = [];
	for (const v of variants) {
		const name = v.$ref?.split("/").pop() ?? "";
		const s = spec.components?.schemas?.[name];
		const required = new Set(s?.required ?? []);
		const ok = IDENTIFIERS.some(
			(id) => columns.has(id) && required.has(id) && s?.properties?.[id] !== undefined && s.properties[id]?.nullable !== true,
		);
		if (!ok) problems.push(`${name}: no non-nullable identifier among the table columns`);
	}
	assert(problems.length === 0, problems.join("; "));
});
