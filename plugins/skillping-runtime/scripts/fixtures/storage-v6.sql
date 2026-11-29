-- Version 6 schema (SkillPing 0.1.2, commit 240fce6), kept to test the migration to records.
CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY,
  codex_task_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('realtime', 'history')),
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  workspace_path TEXT,
  attachment_types_json TEXT,
  body TEXT NOT NULL,
  UNIQUE (codex_task_id, turn_id, message_id)
);
CREATE TABLE IF NOT EXISTS workflows (
  id INTEGER PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global', 'project')),
  scope_value TEXT,
  state TEXT NOT NULL CHECK (state IN ('forming', 'confirmed', 'invalidated')),
  prototype_json TEXT NOT NULL,
  prototype_version INTEGER NOT NULL,
  representatives_json TEXT NOT NULL,
  confirmation_episode_count INTEGER,
  confirmation_task_count INTEGER,
  confirmed_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  cooldown_until INTEGER,
  suppression TEXT NOT NULL CHECK (suppression IN ('none', 'permanent')),
  muted_at INTEGER,
  invalidated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY,
  codex_task_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY,
  prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 2),
  relation TEXT NOT NULL CHECK (relation IN ('new', 'continue', 'modify')),
  fingerprint_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  variables_json TEXT NOT NULL DEFAULT '[]',
  extractor_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (prompt_id, position)
);
CREATE TABLE IF NOT EXISTS dispatches (
  id INTEGER PRIMARY KEY,
  workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  triggered_by_episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('realtime', 'history')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'blocked', 'dispatching', 'dispatched', 'failed', 'cancelled')),
  claimed_codex_task_id TEXT,
  claimed_turn_id TEXT,
  prompt_template_version INTEGER NOT NULL,
  blocked_reason TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_dispatch_per_workflow
  ON dispatches(workflow_id) WHERE state IN ('pending', 'blocked', 'dispatching');
CREATE TABLE IF NOT EXISTS dispatch_search_receipts (
  dispatch_id INTEGER PRIMARY KEY REFERENCES dispatches(id) ON DELETE CASCADE,
  completed_at INTEGER NOT NULL,
  result_count INTEGER NOT NULL CHECK (result_count BETWEEN 0 AND 5)
);
CREATE TABLE IF NOT EXISTS dispatch_turn_receipts (
  codex_task_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (codex_task_id, turn_id)
);
CREATE TABLE IF NOT EXISTS recommendation_requests (
  id TEXT PRIMARY KEY,
  dispatch_id INTEGER NOT NULL UNIQUE REFERENCES dispatches(id) ON DELETE CASCADE,
  cwd TEXT NOT NULL,
  prototype_json TEXT NOT NULL,
  completed_at INTEGER,
  recommendation_count INTEGER CHECK (recommendation_count BETWEEN 0 AND 3),
  CHECK ((completed_at IS NULL AND recommendation_count IS NULL) OR
    (completed_at IS NOT NULL AND recommendation_count IS NOT NULL))
);
ALTER TABLE workflows ADD COLUMN suppression_reason TEXT CHECK (suppression_reason IN ('user', 'covered'));
ALTER TABLE workflows ADD COLUMN recommendation_silenced_by TEXT CHECK (length(recommendation_silenced_by) BETWEEN 1 AND 160);

CREATE TABLE IF NOT EXISTS episode_workflows (
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  observation_id INTEGER NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  capability_json TEXT NOT NULL,
  relevance_order INTEGER NOT NULL CHECK(relevance_order BETWEEN 0 AND 2),
  PRIMARY KEY (episode_id, workflow_id)
);
CREATE INDEX IF NOT EXISTS episode_workflows_by_workflow ON episode_workflows(workflow_id, episode_id);
  
CREATE TABLE IF NOT EXISTS payload_measurements (
id INTEGER PRIMARY KEY,
codex_task_id TEXT NOT NULL,
turn_id TEXT NOT NULL,
occurred_at INTEGER NOT NULL,
expires_at INTEGER NOT NULL,
phase TEXT NOT NULL CHECK (phase IN ('extract', 'review', 'retry', 'evidence_expansion')),
call_sequence INTEGER NOT NULL CHECK (call_sequence > 0),
result_status TEXT NOT NULL CHECK (length(result_status) BETWEEN 1 AND 64),
payload_bytes INTEGER NOT NULL CHECK (payload_bytes >= 0),
estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0),
estimator_version TEXT NOT NULL CHECK (estimator_version = 'byte_div_2_v1'),
budget_mode TEXT NOT NULL CHECK (budget_mode IN ('unbudgeted', 'normal', 'critical')),
applicable_limit INTEGER CHECK (
  (budget_mode = 'unbudgeted' AND applicable_limit IS NULL) OR
  (budget_mode != 'unbudgeted' AND applicable_limit >= 0)
),
UNIQUE (codex_task_id, turn_id, call_sequence)
  );
PRAGMA user_version = 6;
