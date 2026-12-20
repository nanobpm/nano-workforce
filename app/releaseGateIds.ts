// Release-gate element/process ids (issue #1359) — a dependency-free leaf module so modules that
// releaseGate.ts transitively imports (e.g. userTasks.ts) can use them without an import cycle
// (a cycle left RELEASE_APPROVAL_ELEMENT in its TDZ when userTasks.ts evaluated first).
export const RELEASE_GATE_PROCESS_ID = "release-gate";
export const RELEASE_APPROVAL_ELEMENT = "release-approval";
