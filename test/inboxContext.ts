// The variables the Urban Tasks inbox (and the pages `engineForm` drawer) load for a user task and
// PREFILL its form inputs from (nanobpm/nano-ide#603, issue #915). Mirrors `taskVariablesResponse` in
// `@nanobpm/urban` `dist/runtime/core/modules/forms.js` (not exported from the package). Without a
// `userTaskKey` only PROCESS-level variables (`scopeKey === processInstanceKey`) are included; with one
// (the inbox's path since nanobpm/nano-ide#704, issue #1229) the engine narrows the rows to that task's
// own scope chain (process scope, then each enclosing sub-process, nearer scope winning), so a task in a
// sub-process sees the variables seeded on THAT sub-process instance. Truncated previews are omitted,
// and each serialized value is `JSON.parse`d. A form key present here with a non-null value
// is what an operator would see prefilled when the task opens.
import type { WasmEngineClient } from "@nanobpm/urban-testkit";

export async function inboxContext(
  engine: WasmEngineClient,
  processInstanceKey: string,
  userTaskKey?: string,
): Promise<Record<string, unknown>> {
  const rows = await engine.searchVariables(userTaskKey ? { processInstanceKey, userTaskKey } : { processInstanceKey });
  const vars: Record<string, unknown> = {};
  for (const row of rows) {
    if (row.processInstanceKey !== processInstanceKey || row.isTruncated) continue;
    if (!userTaskKey && row.scopeKey !== processInstanceKey) continue;
    try {
      vars[row.name] = JSON.parse(row.value);
    } catch {
      vars[row.name] = row.value;
    }
  }
  return vars;
}

/** The form keys that would open PREFILLED (present with a non-null, non-empty value). */
export async function prefilledKeys(
  engine: WasmEngineClient,
  processInstanceKey: string,
  keys: readonly string[],
  userTaskKey?: string,
): Promise<string[]> {
  const ctx = await inboxContext(engine, processInstanceKey, userTaskKey);
  return keys.filter((k) => ctx[k] !== undefined && ctx[k] !== null && ctx[k] !== "");
}
