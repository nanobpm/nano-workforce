// Score graph-authoring transcripts (issue #1583). With no argument it scores the checked-in
// reference transcripts (the same check the unit test runs). Pass one or more files of transcripts
// recorded from a live agent run to measure first-pass success and call count:
//
//   npm run eval:graph-authoring -- runs/opus-2026-12-20.json
//
// Offline: transcripts are scored by re-planning their intent bodies locally. No model is called.
// Exits non-zero when any transcript fails, so it can gate an opt-in live-eval job.
import { loadEvalSuite, loadTranscripts, scoreAll, summarize } from "../app/graphAuthoringEval.ts";

const suite = loadEvalSuite();
const files = process.argv.slice(2);
const transcripts = files.length === 0 ? suite.reference : files.flatMap(loadTranscripts);
if (transcripts.length === 0) {
  console.error("no transcripts to score: an empty recording cannot pass the eval");
  process.exit(1);
}
const summary = summarize(await scoreAll(suite.scenarios, transcripts));

for (const s of summary.scores) {
  const mark = s.passed ? (s.firstPass ? "PASS (first pass)" : "PASS (recovered)") : "FAIL";
  console.log(`${mark.padEnd(18)} ${s.scenario.padEnd(28)} calls=${s.calls} rejectedPlans=${s.rejectedPlans}`);
  for (const f of s.findings) console.log(`    - ${f}`);
}
console.log(
  `\n${summary.passed}/${summary.scenarios} passed; first-pass ${summary.firstPass}/${summary.scenarios} (${(summary.firstPassRate * 100).toFixed(0)}%); mean calls ${summary.meanCalls.toFixed(2)}`,
);
if (summary.passed !== summary.scenarios) process.exitCode = 1;
