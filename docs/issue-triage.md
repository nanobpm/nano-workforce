# Issue triage (`issue-triage.bpmn`) — operator guide

Issue: https://github.com/nanobpm/nano-workforce/issues/1157

The issue-triage process takes one GitHub issue, checks that it can be reproduced, asks the
author for anything missing, and records a narrated "before" video of the bug. A human approves
the video before it is posted to the issue.

```
start → read issue → completeness decision ─┬─ all present (confident) ──────────────┐
                                            ├─ some missing (confident) → ask author  │
                                            └─ low confidence → draft agent ─┬─ ask   │
                                                                             └─ ok ───┤
ask author → [author reply | reply timeout] → reply: read issue again / timeout: stale │
video agent (Playwright + Kokoro + ffmpeg) ◄──────────────────────────────────────────┘
  → review (user task) → approve: post the video to the issue / reject: re-record with feedback
```

Each agent and decision step has an SLA boundary (`NANO_PR_AGENT_SLA_TIMEOUT`, default `PT2H`).
When it fires, the run ends as `failed`.

## Starting a triage and reading its status

- **UI:** the **Triage** page (top nav) has a *Start triage* form (issue URL or `owner/repo#N`)
  and a grid of every run with its status, video and the posted comment.
- **API:** `POST /app/api/actions/start/triage` with `{"issue": "owner/repo#123"}`. The optional
  `"replyTimeout"` is an ISO-8601 duration that overrides the reply timeout for this run. It
  returns `{triageKey, processInstanceKey, status}`: `400` if the reference doesn't parse, `409`
  if a run for the issue is still live.
  `GET /app/api/triage?issue=owner/repo#123` returns that run; without `issue` it lists every
  run. Both are in `openapi.yaml` (`startTriage`, `getTriage`).

Statuses (`triage_runs.status`): `triaging` → `awaiting_author` → `recording` →
`awaiting_review` → `posted`; terminal alternatives `stale` (no reply before the timeout),
`failed` (an SLA elapsed), `abandoned` (the instance was cancelled).

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `NANO_TRIAGE_REPLY_TIMEOUT` | `P7D` | How long to wait for the author's reply before the run ends `stale` (ISO-8601 duration; declared in `app/contracts.ts`). |
| `NANO_PR_AGENT_SLA_TIMEOUT` | `PT2H` | The ceiling (absolute time limit, from the claim) of each agent/decision step (shared with the other processes). |

The poller (`pollTriageReplies` in `app/triage.ts`, run on every poll pass) watches each
`awaiting_author` run's comments. It correlates the author's first reply posted after the request
(not a bot's, and not the app's own marked comment) as the `triage-author-reply` message.

## Workers to staff

| Job type | Kind | Where |
|---|---|---|
| `pr.triage-*` | in-app workers | the app itself |
| `senior:triage-assess` | **decision task** (`--protocol decide`) | any host with nano-coder ≥ the `--decide` release |
| `senior:triage` | coding agent (draft the request when the decision was unsure) | any fleet worker |
| `senior:triage-video` | coding agent (record the video) | **the video host** only (needs the tooling below); opted out of `--auto`, so subscribe explicitly with `--job-type senior:triage-video` |

### The completeness decision (`--protocol decide`)

`assess` is marked with `io.nanobpm.agentTask.protocol=decide`, so `--auto` coding workers skip
it. A decision worker answers it with one `nano-coder --decide -` run over the linked decision
JSON, `resources/prompts/triage-assess.json`. That JSON asks three yes/no `choice` questions:
`has_repro_steps`, `has_expected_vs_actual` and `has_version_env`. The decision state is the
`decisionState` variable, which `pr.triage-fetch` fills with the issue title, body and human
comments. The answers land in `decision`. `gw-assess` routes with FEEL:

- every answer `yes` with `confidence >= 0.7` → the video;
- every answer confident (≥ 0.7), at least one `no` → `pr.triage-request-info` posts a
  deterministic comment listing exactly the missing items (the same text every time);
- anything else (low confidence, a refused or missing answer) → the `senior:triage` coding
  agent re-reads the issue and drafts the request, so a hesitant answer never posts a wrong one.

Requirements:

- a **nano-coder build that includes https://github.com/nanobpm/nano-coder/pull/425**
  (`--decide`);
- **c8ctl-plugin-nano** with decision workers,
  https://github.com/jwulf/c8ctl-plugin-nano/pull/391 and
  https://github.com/jwulf/c8ctl-plugin-nano/pull/392 (`--protocol decide`, and `--auto` routing
  by the protocol marker).

```bash
c8ctl nano hire --name decider --rank senior \
  --command nano-coder --model github-copilot/gpt-6-luna-decisions --protocol decide
c8ctl nano work decider --auto     # every decision task on the engine
```

`--protocol decide` runs on the host only; it does not combine with a container `--sandbox`.
`npm run check:prompts` validates the decision JSON of every `protocol=decide` task against the
`nano-coder --decide` input schema, so a malformed decision prompt fails CI instead of failing
the job at runtime.

## The video host

The `senior:triage-video` agent reproduces the bug with **Playwright**, records the screen,
narrates it with **Kokoro TTS** and muxes both with **ffmpeg** into an H.264/AAC MP4. It
publishes the MP4 as an asset on the repository's `triage-videos` prerelease. Install the tooling
on the host that runs the video worker.

### 1. System packages: espeak-ng and ffmpeg

```bash
sudo apt-get update
sudo apt-get install -y espeak-ng ffmpeg      # e.g. espeak-ng 1.51, ffmpeg 6.1.1
```

Kokoro uses `espeak-ng` for grapheme-to-phoneme fallback; `ffmpeg` muxes the narration into the
recording.

### 2. Kokoro TTS (uv venv, CPU-only)

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh                   # uv → ~/.local/bin (e.g. 0.13.12)
uv venv --python 3.12 ~/.local/share/kokoro/.venv
uv pip install --python ~/.local/share/kokoro/.venv \
  --index-url https://download.pytorch.org/whl/cpu torch           # CPU-only torch (no GPU on the VM)
uv pip install --python ~/.local/share/kokoro/.venv kokoro==0.9.4 soundfile
```

Install the entry point `~/.local/bin/kokoro-tts` (the video agent calls only this):

```bash
cat > ~/.local/bin/kokoro-tts <<'EOF'
#!/usr/bin/env bash
# kokoro-tts "TEXT" OUT.wav [voice] — offline Kokoro narration, 24 kHz WAV.
set -euo pipefail
export HF_HUB_OFFLINE=1
exec ~/.local/share/kokoro/.venv/bin/python - "$@" <<'PY'
import sys
import numpy as np
import soundfile as sf
from kokoro import KPipeline
text, out = sys.argv[1], sys.argv[2]
voice = sys.argv[3] if len(sys.argv) > 3 else "af_heart"
pipeline = KPipeline(lang_code=voice[0])
audio = [a for _, _, a in pipeline(text, voice=voice)]
sf.write(out, np.concatenate(audio), 24000)
PY
EOF
chmod +x ~/.local/bin/kokoro-tts
```

Then **warm the cache once, online**, so the model, the spaCy data and all 54 voices are on
disk. Do this with `HF_HUB_OFFLINE` unset, for example by synthesising one sentence per voice.
After that the wrapper's `HF_HUB_OFFLINE=1` keeps every run offline, and Kokoro never writes
outside the job workspace. Smoke-test it:

```bash
kokoro-tts "The save button returns an error." /tmp/t.wav && ffprobe -hide_banner /tmp/t.wav   # 24000 Hz
```

The entry point is `kokoro-tts "TEXT" out.wav [voice]`. The default voice is `af_heart` and the
output is a 24 kHz WAV. On CPU it runs at about 0.5–1× real time.

### 3. Playwright

The agent runs Playwright from the repository under test (or with `npx playwright`). Install the
browsers and their system dependencies once:

```bash
npx playwright install --with-deps chromium
```

### 4. Sandbox notes

- The video agent writes every file (recording, WAV, MP4) **inside its job workspace**.
- Kokoro runs offline (`HF_HUB_OFFLINE=1`) against a pre-filled cache, so it needs no network and
  no write access outside the workspace. It works with the Hugging Face cache read-only.
- If the worker's read confinement is on (nano-coder `read_confine`), add
  `~/.local/share/kokoro` and `~/.cache/huggingface` to the readable paths. Otherwise
  `kokoro-tts` cannot load its venv, model or voices.
- `gh` must be able to upload release assets (`gh release upload`) from the worker.
