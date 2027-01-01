// Retry-state sequences whose first step after the initial send-back is `send-back` (issues #1893, #1930).
// One shard of the matrix per file (issue #2107); the harness and invariants are in test/closerLookFlow.ts.
import { registerRetrySequences } from "../test/closerLookFlow.ts";

registerRetrySequences("send-back");
