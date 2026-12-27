-- Issue #1555 (part of #1551): the compute-usage projection — one row per foreground Bash
-- TOOL_RESULT history item read from Nano Engine Agent Instance History. Engine history stays
-- authoritative; this is a derived, resumable, idempotent read model (app/computeCollect.ts).
-- Only allowlisted enums and counters are stored: never raw commands, arguments, output, paths,
-- environment or credentials. EXPAND (additive) only. No BEGIN/COMMIT: the runner wraps each file.

-- One row per history item; UNIQUE (agent instance, history item) makes every re-read an upsert,
-- so a duplicate read, a restart or a status change can never double-charge a command.
CREATE TABLE IF NOT EXISTS compute_command_usage (
  agent_instance_key TEXT NOT NULL,
  history_item_key TEXT NOT NULL,
  -- The activation that produced the item (jobLeaseToken, else jobKey, else elementInstanceKey).
  -- Calls are correlated WITHIN an activation, never by toolCallId alone.
  activation_key TEXT,
  -- The call this result answers (correlation key within the activation; not a raw command).
  tool_call_id TEXT,
  job_key TEXT,
  element_instance_key TEXT,
  process_instance_key TEXT,
  root_process_instance_key TEXT,
  process_definition_id TEXT,
  element_id TEXT,
  produced_at TEXT,
  -- PENDING / COMMITTED / DISCARDED, reconciled on re-read (superseded attempts still count).
  commit_status TEXT NOT NULL,
  -- Fixed enums from app/commandClassifier.ts; 'unknown' until the call item is correlated.
  command_family TEXT NOT NULL DEFAULT 'unknown',
  command_kind TEXT NOT NULL DEFAULT 'unknown',
  command_scope TEXT NOT NULL DEFAULT 'unknown',
  -- measured | absent | unknown_version | malformed (app/toolResources.ts). Unmeasured is not zero:
  -- the counters below are NULL unless measured.
  measurement_state TEXT NOT NULL,
  wall_us INTEGER,
  user_us INTEGER,
  system_us INTEGER,
  cpu_us INTEGER,
  max_rss_bytes INTEGER,
  collected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_instance_key, history_item_key)
);
CREATE INDEX IF NOT EXISTS ix_compute_command_usage_produced ON compute_command_usage (produced_at);
CREATE INDEX IF NOT EXISTS ix_compute_command_usage_pi ON compute_command_usage (root_process_instance_key);

-- Classified Bash TOOL_CALL items (enums only) so a result read on a later page or pass is still
-- correlated to its call within the same activation.
CREATE TABLE IF NOT EXISTS compute_tool_calls (
  agent_instance_key TEXT NOT NULL,
  history_item_key TEXT NOT NULL,
  activation_key TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  command_family TEXT NOT NULL,
  command_kind TEXT NOT NULL,
  command_scope TEXT NOT NULL,
  PRIMARY KEY (agent_instance_key, history_item_key, tool_call_id)
);
CREATE INDEX IF NOT EXISTS ix_compute_tool_calls_corr ON compute_tool_calls (agent_instance_key, activation_key, tool_call_id);

-- Per agent instance collection cursor.
CREATE TABLE IF NOT EXISTS compute_collect_runs (
  agent_instance_key TEXT PRIMARY KEY,
  process_instance_key TEXT,
  root_process_instance_key TEXT,
  process_definition_id TEXT,
  element_id TEXT,
  instance_status TEXT,
  last_updated_date TEXT,
  -- Resume cursor of an incomplete history read (NULL = from the start).
  resume_after TEXT,
  -- lastUpdatedDate fully read up to (NULL = never fully read).
  read_through TEXT,
  -- 1 once a terminal instance's final reconciliation completed; never re-read afterwards.
  finalized INTEGER NOT NULL DEFAULT 0,
  partial INTEGER NOT NULL DEFAULT 0,
  -- Key of the last item consumed on the resume_after page (so an oversized page still makes
  -- progress). A KEY, not a positional count: history expiry can drop the page's prefix, and a count
  -- would then skip unread items.
  resume_key TEXT,
  -- 1 while a terminal instance's final full reconciliation spans several passes.
  final_phase INTEGER NOT NULL DEFAULT 0,
  -- Rotating position of the PENDING-key re-read (NULL = from the first pending key).
  pending_after TEXT,
  -- 1 when the last pass starved the PENDING re-read (the tail ran first and left it incomplete): the
  -- next pass reads PENDING keys first, so the two phases alternate and neither starves the other.
  pending_first INTEGER NOT NULL DEFAULT 0,
  -- Last collection attempt: the work list rotates least-recently-attempted first (no starvation).
  last_attempt_at TEXT,
  -- An allowlisted failure code (never a raw message).
  last_error TEXT,
  updated_at TEXT NOT NULL
);

-- Singleton collector state: discovery watermark and lag/error/partial indicators.
CREATE TABLE IF NOT EXISTS compute_collect_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  watermark TEXT,
  last_pass_at TEXT,
  last_complete_at TEXT,
  lag_ms INTEGER,
  partial INTEGER NOT NULL DEFAULT 0,
  budget_exhausted INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  runs_pending INTEGER NOT NULL DEFAULT 0,
  -- A forward discovery window still being listed: its bounds and the listing cursor. The watermark
  -- advances to the window end only once the whole window (incl. a large equal-timestamp tie) is read.
  discovery_start TEXT,
  discovery_end TEXT,
  discovery_after TEXT,
  -- A truncated late-visible OVERLAP window still being listed, persisted independently of forward
  -- discovery so a late instance past the overlap budget is reached before it ages out.
  overlap_start TEXT,
  overlap_end TEXT,
  overlap_after TEXT
);
