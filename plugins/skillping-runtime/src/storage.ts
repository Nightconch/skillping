import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { hasPromptExcerpt } from "./privacy.js";
import { finishRecommendationSchema, groupCardSchema, recommendationUnavailableReasonSchema, type GroupCardFields } from "./domain.js";
import { RECOMMENDATION_PACES, RECOMMENDATION_WINDOW_DAYS, type RecommendationPace } from "./config.js";
import {
  NEAR_CHECK_GROUP_CAP, NEAR_CHECK_MIN_SIMILARITY, NEAR_CHECK_UNSORTED_CAP, REGROUP_ATTEMPTS_PER_DAY, REGROUP_RECORD_CAP, carryOverIds, cardExamples, inheritedFrom,
  keywordIndex, selectRegroupInput, summaryText, workSummarySchema,
  type GroupCard, type GroupRecord, type NearCheck, type RegroupGroup, type RegroupInput, type WorkSummary
} from "./grouping.js";

type StorageCode = "DB_BUSY" | "DB_CORRUPT" | "DB_UNAVAILABLE";
const BUSY_RETRY_DELAY_MS = 25;
const SCHEMA_VERSION = 7;
const WORKFLOW_WINDOW_MS = RECOMMENDATION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
// Outlives the 20s Stop budget so concurrent readers cannot retire a live claim.
export const DISPATCH_CLAIM_TIMEOUT_MS = 30_000;
// Host search and bounded body reading happen between tool calls; expiry is checked lazily.
export const WEB_RECOMMENDATION_TIMEOUT_MS = 10 * 60_000;
// Include existing aggregate failures; checked causes share their retention and retry limits.
const RETRYABLE_DISPATCH_ERRORS_SQL = ["search_unavailable", "dispatch_interrupted",
  ...recommendationUnavailableReasonSchema.options.map(reason => `search_unavailable:${reason}`)]
  .map(code => `'${code}'`).join(",");

export class StorageError extends Error {
  readonly code: StorageCode;

  constructor(code: StorageCode) {
    super(code);
    this.code = code;
  }
}

export type WorkRecordInput = {
  codex_task_id: string;
  turn_id: string;
  source: "realtime" | "history";
  occurred_at: number;
  expires_at: number;
  workspace_path?: string;
  prompt: string;
  summary: WorkSummary;
};

export type AddRecordResult = { record_id: number; created: boolean; near: NearCheck | null };

export type StorageStatusCounts = {
  records: number;
  groups: number;
  pending: number;
  blocked: number;
  cooldown: number;
  suppressed: number;
  invalidated: number;
};

export type WorkflowFeedback = "cooldown" | "suppress" | "invalidate" | "cover" | "reopen_covered";

export type DispatchClaim = {
  id: number;
  recommendation_id?: string;
  workflow_id: number;
  created_at: number;
  confirmation_episode_count: number;
  confirmation_task_count: number;
  trigger_source: "realtime" | "history";
  blocked_before: boolean;
  prototype: GroupCardFields;
  examples: WorkSummary[];
};

export type ObservationControls = { detectionEnabled: boolean; recommendationEnabled: boolean };

export type RegroupSnapshot = {
  token: string;
  day: string;
  previousAttemptDay: string | null;
  maxRecordId: number;
  input: RegroupInput;
  /** Current group of every regrouped record, by group id. */
  membership: Map<number, number[]>;
};

export type RegroupOutcome =
  | { status: "applied"; groups: number; grouped: number; ungrouped: number }
  | { status: "deferred" | "stale" };

export type Storage = {
  addRecord(value: WorkRecordInput, readControls: () => Promise<ObservationControls>, options?: { nearCheck: boolean }): Promise<AddRecordResult | undefined>;
  assignToGroup(value: { recordId: number; workflowId: number | "new"; also?: number[]; codexTaskId: string; turnId: string }, readControls: () => Promise<ObservationControls>): Promise<{ assigned: boolean; queued: boolean }>;
  regroupDue(day: string): Promise<boolean>;
  beginRegroup(day: string, cap?: number): Promise<RegroupSnapshot | undefined>;
  applyRegroup(snapshot: RegroupSnapshot, groups: RegroupGroup[]): Promise<RegroupOutcome>;
  /** A regroup whose call failed may run again on a later request the same day, up to the daily attempts. */
  releaseFailedRegroup(snapshot: RegroupSnapshot): Promise<void>;
  applyWorkflowFeedback(value: { action: WorkflowFeedback; codexTaskId: string; workflowId?: number; dispatchId?: number; changedAt: number }): Promise<boolean | "user_refusal" | "not_covered">;
  cancelOpenDispatches(finishedAt: number): Promise<void>;
  retryUnverifiedDispatch(dispatchId: number, at: number): Promise<boolean>;
  claimDispatch(value: { codexTaskId: string; turnId: string; cwd: string; claimedAt: number; recommendation?: "web" }): Promise<DispatchClaim | undefined>;
  finishRecommendation(value: import("./domain.js").FinishRecommendationInput & { finishedAt: number; dispatchEnabled: () => Promise<boolean> }): Promise<boolean>;
  interruptRecommendation(value: { codexTaskId: string; turnId: string; finishedAt: number }): Promise<void>;
  failDispatch(value: { dispatchId: number; codexTaskId: string; turnId: string; errorCode: string; finishedAt: number }): Promise<boolean>;
  getStatusCounts(): Promise<StorageStatusCounts>;
  isOpen(): boolean;
  ensureOpen(): void;
  release(): void;
  close(): void;
};

type WorkflowRow = {
  id: number;
  state: "active" | "invalidated";
  prototype_json: string;
  suppression: "none" | "permanent";
  suppression_reason: "user" | "covered" | null;
  recommendation_silenced_by: string | null;
  cooldown_until: number | null;
  muted_at: number | null;
  last_seen_at: number;
  updated_at: number;
};

export function meetsThreshold(counts: { episode_count: number; task_count: number }, pace: RecommendationPace = "balanced") {
  const conditions = RECOMMENDATION_PACES[pace];
  return counts.episode_count >= conditions.min_occurrences && counts.task_count >= conditions.min_chats;
}

export function workspaceKey(value: string | null | undefined) {
  const candidate = value?.trim();
  return candidate && path.isAbsolute(candidate) ? path.resolve(candidate).replace(/\\/g, "/").toLowerCase() : null;
}

/** Local calendar day of a timestamp, as the daily regroup counts days. */
export function localDay(at: number) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function storageCode(error: unknown): StorageCode {
  if (error instanceof StorageError) return error.code;
  const text = `${(error as { code?: unknown })?.code ?? ""} ${(error as Error)?.message ?? ""}`.toLowerCase();
  if (text.includes("busy") || text.includes("locked")) return "DB_BUSY";
  if (text.includes("corrupt") || text.includes("malformed") || text.includes("not a database")) return "DB_CORRUPT";
  return "DB_UNAVAILABLE";
}

function recoverDispatches(db: DatabaseSync, now: number) {
  db.prepare(`UPDATE dispatches SET state = 'failed', error_code = 'dispatch_interrupted', finished_at = ?
    WHERE state = 'dispatching' AND (claimed_at IS NULL OR claimed_at <= ? - CASE
      WHEN EXISTS (SELECT 1 FROM recommendation_requests r WHERE r.dispatch_id=dispatches.id) THEN ? ELSE ? END)`)
    .run(now, now, WEB_RECOMMENDATION_TIMEOUT_MS, DISPATCH_CLAIM_TIMEOUT_MS);
}

const CURRENT_TABLES = `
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
    state TEXT NOT NULL CHECK (state IN ('active', 'invalidated')),
    prototype_json TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    cooldown_until INTEGER,
    suppression TEXT NOT NULL CHECK (suppression IN ('none', 'permanent')),
    suppression_reason TEXT CHECK (suppression_reason IN ('user', 'covered')),
    recommendation_silenced_by TEXT CHECK (length(recommendation_silenced_by) BETWEEN 1 AND 160),
    muted_at INTEGER,
    invalidated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY,
    prompt_id INTEGER NOT NULL UNIQUE REFERENCES prompts(id) ON DELETE CASCADE,
    summary_json TEXT NOT NULL,
    workflow_id INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_by_workflow ON records(workflow_id);
  CREATE TABLE IF NOT EXISTS dispatches (
    id INTEGER PRIMARY KEY,
    workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    triggered_codex_task_id TEXT,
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
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

const text = (value: unknown, limit: number) => String(value ?? "").replaceAll(/\s+/gu, " ").trim().slice(0, limit);

/** Group card and record summary of a version 6 Workflow prototype or observation fingerprint. */
function legacyCard(prototypeJson: string): GroupCardFields {
  let value: { core_goal?: unknown; output?: unknown; essential_steps?: unknown } = {};
  try { value = JSON.parse(prototypeJson) as typeof value; } catch { /* keep the fallback card */ }
  const goal = text(value.core_goal, 300) || "Repeated work";
  const steps = Array.isArray(value.essential_steps) ? value.essential_steps.map(step => text(step, 120)).filter(Boolean).join("; ") : "";
  return { name: goal.slice(0, 120), definition: text(`${goal}${steps ? `. Method: ${steps}` : ""}${value.output ? `. Output: ${text(value.output, 200)}` : ""}`, 600) };
}
function legacySummary(fingerprintJson: string): WorkSummary {
  let value: { core_goal?: unknown; input_roles?: unknown; output?: unknown; essential_steps?: unknown } = {};
  try { value = JSON.parse(fingerprintJson) as typeof value; } catch { /* keep the fallback summary */ }
  const list = (items: unknown) => Array.isArray(items) ? items.map(item => text(item, 120)).filter(Boolean).join("; ") : "";
  const pad = (item: string, fallback: string) => item.length >= 3 ? item : fallback;
  return {
    goal: pad(text(value.core_goal, 300), "Earlier recorded work"),
    method: pad(text(list(value.essential_steps), 400), "Not recorded"),
    output: pad(text(value.output, 200), "Not recorded"),
    conditions: text(list(value.input_roles) ? `Inputs: ${list(value.input_roles)}` : "", 300),
  };
}

/** Converts a version 6 database (observations, episodes, prototypes) to records and group cards. */
function migrateFromVersion6(db: DatabaseSync) {
  const workflows = db.prepare(`SELECT id, state, prototype_json, last_seen_at, cooldown_until, suppression, suppression_reason,
    recommendation_silenced_by, muted_at, invalidated_at, created_at, updated_at FROM workflows`).all();
  // One record per Episode: its first prompt, its latest description and its most relevant Workflow.
  const episodes = db.prepare(`SELECT e.id,
      (SELECT o.prompt_id FROM observations o WHERE o.episode_id=e.id ORDER BY o.id LIMIT 1) AS prompt_id,
      (SELECT o.fingerprint_json FROM observations o WHERE o.episode_id=e.id ORDER BY o.id DESC LIMIT 1) AS fingerprint_json,
      (SELECT MIN(o.created_at) FROM observations o WHERE o.episode_id=e.id) AS created_at,
      (SELECT ew.workflow_id FROM episode_workflows ew WHERE ew.episode_id=e.id ORDER BY ew.relevance_order, ew.workflow_id LIMIT 1) AS workflow_id
    FROM episodes e ORDER BY e.id`).all();
  const dispatches = db.prepare(`SELECT d.*, e.codex_task_id AS triggered_codex_task_id FROM dispatches d
    LEFT JOIN episodes e ON e.id=d.triggered_by_episode_id ORDER BY d.id`).all();
  const requests = db.prepare("SELECT * FROM recommendation_requests").all();
  const receipts = db.prepare("SELECT * FROM dispatch_search_receipts").all();
  db.exec(`DROP TABLE IF EXISTS payload_measurements; DROP TABLE IF EXISTS episode_workflows; DROP TABLE IF EXISTS observations;
    DROP TABLE IF EXISTS recommendation_requests; DROP TABLE IF EXISTS dispatch_search_receipts; DROP TABLE IF EXISTS dispatches;
    DROP TABLE IF EXISTS episodes; DROP TABLE IF EXISTS workflows;`);
  db.exec(CURRENT_TABLES);
  const insertWorkflow = db.prepare(`INSERT INTO workflows (id, state, prototype_json, last_seen_at, cooldown_until, suppression,
    suppression_reason, recommendation_silenced_by, muted_at, invalidated_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of workflows) insertWorkflow.run(Number(row.id), row.state === "invalidated" ? "invalidated" : "active",
    JSON.stringify(legacyCard(String(row.prototype_json))), Number(row.last_seen_at), row.cooldown_until ?? null, String(row.suppression),
    row.suppression_reason ?? null, row.recommendation_silenced_by ?? null, row.muted_at ?? null, row.invalidated_at ?? null,
    Number(row.created_at), Number(row.updated_at));
  const workflowIds = new Set(workflows.map(row => Number(row.id)));
  const insertRecord = db.prepare("INSERT OR IGNORE INTO records (prompt_id, summary_json, workflow_id, created_at) VALUES (?,?,?,?)");
  for (const row of episodes) {
    if (row.prompt_id === null || row.fingerprint_json === null) continue;
    if (!db.prepare("SELECT 1 FROM prompts WHERE id=?").get(Number(row.prompt_id))) continue;
    const workflowId = row.workflow_id === null || !workflowIds.has(Number(row.workflow_id)) ? null : Number(row.workflow_id);
    insertRecord.run(Number(row.prompt_id), JSON.stringify(legacySummary(String(row.fingerprint_json))), workflowId, Number(row.created_at ?? 0));
  }
  const insertDispatch = db.prepare(`INSERT INTO dispatches (id, workflow_id, triggered_codex_task_id, trigger_source, state,
    claimed_codex_task_id, claimed_turn_id, prompt_template_version, blocked_reason, error_code, created_at, claimed_at, finished_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of dispatches) {
    if (!workflowIds.has(Number(row.workflow_id))) continue;
    insertDispatch.run(Number(row.id), Number(row.workflow_id), row.triggered_codex_task_id ?? null, String(row.trigger_source), String(row.state),
      row.claimed_codex_task_id ?? null, row.claimed_turn_id ?? null, Number(row.prompt_template_version), row.blocked_reason ?? null,
      row.error_code ?? null, Number(row.created_at), row.claimed_at ?? null, row.finished_at ?? null);
  }
  const dispatchIds = new Set(dispatches.filter(row => workflowIds.has(Number(row.workflow_id))).map(row => Number(row.id)));
  const insertRequest = db.prepare(`INSERT INTO recommendation_requests (id, dispatch_id, cwd, prototype_json, completed_at, recommendation_count)
    VALUES (?,?,?,?,?,?)`);
  for (const row of requests) if (dispatchIds.has(Number(row.dispatch_id))) insertRequest.run(String(row.id), Number(row.dispatch_id),
    String(row.cwd), JSON.stringify(legacyCard(String(row.prototype_json))), row.completed_at ?? null, row.recommendation_count ?? null);
  const insertReceipt = db.prepare("INSERT INTO dispatch_search_receipts (dispatch_id, completed_at, result_count) VALUES (?,?,?)");
  for (const row of receipts) if (dispatchIds.has(Number(row.dispatch_id))) insertReceipt.run(Number(row.dispatch_id), Number(row.completed_at), Number(row.result_count));
  // The first daily regroup sorts migrated history with the current method.
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('regroup_done_record_id', '0')").run();
}

function schema(db: DatabaseSync, now: number) {
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (![0, 6, SCHEMA_VERSION].includes(version)) throw new StorageError("DB_UNAVAILABLE");
  if (version === 0 && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get()) {
    throw new StorageError("DB_UNAVAILABLE");
  }
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 250;");
  db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;");
  try {
    if (version === 6) migrateFromVersion6(db);
    else db.exec(CURRENT_TABLES);
    if (db.prepare("PRAGMA foreign_key_check").all().length) throw new StorageError("DB_CORRUPT");
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
  recoverDispatches(db, now);
}

export async function openStorage(options: { filename: string; now: () => number; recommendationPace?: () => RecommendationPace }): Promise<Storage> {
  const meetsCurrentThreshold = (counts: { episode_count: number; task_count: number }) =>
    meetsThreshold(counts, options.recommendationPace?.() ?? "balanced");
  let initializedSchemaVersion: number | undefined;
  const openOnce = () => {
    let opened: DatabaseSync | undefined;
    try {
      opened = new DatabaseSync(options.filename);
      opened.exec("PRAGMA busy_timeout = 250;");
      const version = Number(opened.prepare("PRAGMA user_version").get()!.user_version);
      const structure = Number(opened.prepare("PRAGMA schema_version").get()!.schema_version);
      // Idle reads must not acquire a migration write lock for an unchanged, validated schema.
      if (version === SCHEMA_VERSION && structure === initializedSchemaVersion &&
          opened.prepare("PRAGMA journal_mode").get()!.journal_mode === "wal") {
        opened.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
        if (opened.prepare("PRAGMA foreign_key_check").all().length) throw new StorageError("DB_CORRUPT");
      } else {
        schema(opened, options.now());
        initializedSchemaVersion = Number(opened.prepare("PRAGMA schema_version").get()!.schema_version);
      }
      return opened;
    } catch (error) {
      opened?.close();
      throw new StorageError(storageCode(error));
    }
  };
  let opened: DatabaseSync | undefined;
  try {
    opened = openOnce();
  } catch (error) {
    if (!(error instanceof StorageError) || error.code !== "DB_BUSY") throw error;
    await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAY_MS));
    opened = openOnce();
  }

  let nextCleanupAt = 0;
  let cleanupDataVersion: number | undefined;
  let closed = false;
  const db = new Proxy({} as DatabaseSync, { get(_target, property) {
    if (closed) throw new StorageError("DB_UNAVAILABLE");
    const current = opened ??= openOnce();
    const value = Reflect.get(current, property, current);
    return typeof value === "function" ? value.bind(current) : value;
  } });
  const transaction = <T>(work: () => T): T => {
    let active = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      active = true;
      const result = work();
      db.exec("COMMIT");
      active = false;
      return result;
    } catch (error) {
      if (active) { try { db.exec("ROLLBACK"); } catch {} }
      throw new StorageError(storageCode(error));
    }
  };
  const withBusyRetry = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) {
      if (storageCode(error) !== "DB_BUSY") throw new StorageError(storageCode(error));
      await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_DELAY_MS));
      try { return await work(); } catch (retryError) { throw new StorageError(storageCode(retryError)); }
    }
  };
  const cleanup = () => {
    const now = options.now();
    if (closed) return;
    let active = false;
    try {
      const dataVersion = Number(db.prepare("PRAGMA data_version").get()!.data_version);
      if (now < nextCleanupAt && dataVersion === cleanupDataVersion) return;
      db.exec("BEGIN IMMEDIATE");
      active = true;
      recoverDispatches(db, now);
      db.prepare("DELETE FROM dispatch_turn_receipts WHERE claimed_at <= ?").run(now - WORKFLOW_WINDOW_MS);
      db.prepare("DELETE FROM prompts WHERE expires_at <= ? OR occurred_at <= ?").run(now, now - WORKFLOW_WINDOW_MS);
      db.prepare(`DELETE FROM workflows WHERE suppression != 'permanent' AND recommendation_silenced_by IS NULL
        AND (cooldown_until IS NULL OR cooldown_until <= ?) AND last_seen_at <= ?
        AND NOT EXISTS (SELECT 1 FROM records r WHERE r.workflow_id = workflows.id)`).run(now, now - WORKFLOW_WINDOW_MS);
      db.prepare(`DELETE FROM dispatches WHERE state IN ('dispatched', 'failed', 'cancelled')
        AND NOT (COALESCE(error_code, '') IN (${RETRYABLE_DISPATCH_ERRORS_SQL}) AND finished_at > ?) AND id NOT IN (
        SELECT d.id FROM dispatches d WHERE d.state IN ('dispatched', 'failed', 'cancelled') AND NOT EXISTS (
          SELECT 1 FROM dispatches newer WHERE newer.workflow_id = d.workflow_id AND newer.state IN ('dispatched', 'failed', 'cancelled')
          AND (COALESCE(newer.finished_at, newer.created_at) > COALESCE(d.finished_at, d.created_at)
            OR (COALESCE(newer.finished_at, newer.created_at) = COALESCE(d.finished_at, d.created_at) AND newer.id > d.id))))`).run(now - 3_600_000);
      const next = db.prepare(`SELECT MIN(at) AS at FROM (
        SELECT MIN(expires_at, occurred_at + ?) AS at FROM prompts
        UNION ALL SELECT last_seen_at + ? FROM workflows WHERE suppression != 'permanent' AND recommendation_silenced_by IS NULL
        UNION ALL SELECT claimed_at + CASE WHEN EXISTS (SELECT 1 FROM recommendation_requests r
          WHERE r.dispatch_id=dispatches.id) THEN ${WEB_RECOMMENDATION_TIMEOUT_MS} ELSE ? END FROM dispatches WHERE state = 'dispatching'
        UNION ALL SELECT claimed_at + ? FROM dispatch_turn_receipts)`)
        .get(WORKFLOW_WINDOW_MS, WORKFLOW_WINDOW_MS, DISPATCH_CLAIM_TIMEOUT_MS, WORKFLOW_WINDOW_MS) as { at: number | null };
      db.exec("COMMIT");
      active = false;
      nextCleanupAt = next.at ?? Infinity;
      cleanupDataVersion = dataVersion;
      // Best effort: a concurrent SQLite reader can keep WAL pages pinned.
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
    } catch {
      if (active) { try { db.exec("ROLLBACK"); } catch {} }
      // Logical predicates below remain authoritative if physical deletion fails.
    }
  };
  const parseCard = (value: string): GroupCardFields => {
    const parsed = groupCardSchema.safeParse((() => { try { return JSON.parse(value); } catch { return undefined; } })());
    return parsed.success ? parsed.data : { name: "Repeated work", definition: "" };
  };
  const parseSummary = (value: string) => JSON.parse(value) as WorkSummary;
  const workflowRow = (id: number) => db.prepare("SELECT * FROM workflows WHERE id = ?").get(id) as WorkflowRow | undefined;
  const meta = (key: string) => (db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string | null) => value === null
    ? db.prepare("DELETE FROM meta WHERE key=?").run(key)
    : db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  const countsFor = (workflowId: number, at: number) => db.prepare(`SELECT COUNT(r.id) AS episode_count,
      COUNT(DISTINCT p.codex_task_id) AS task_count FROM records r JOIN prompts p ON p.id=r.prompt_id
      WHERE r.workflow_id=? AND p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=?`)
    .get(workflowId, at, at-WORKFLOW_WINDOW_MS, at) as { episode_count: number; task_count: number };
  const membersFor = (workflowId: number, at: number) => db.prepare(`SELECT r.id, r.summary_json, p.codex_task_id, p.occurred_at
      FROM records r JOIN prompts p ON p.id=r.prompt_id
      WHERE r.workflow_id=? AND p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=? ORDER BY p.occurred_at, r.id`)
    .all(workflowId, at, at-WORKFLOW_WINDOW_MS, at) as Array<{ id: number; summary_json: string; codex_task_id: string; occurred_at: number }>;
  const cardOf = (row: WorkflowRow, at: number): GroupCard => {
    const members = membersFor(row.id, at);
    const card = parseCard(row.prototype_json);
    return { id: row.id, name: card.name, definition: card.definition, size: members.length,
      examples: cardExamples(members).map(member => parseSummary(member.summary_json)) };
  };
  const touchWorkflow = (id: number, at: number) => {
    const latest = db.prepare(`SELECT MAX(p.occurred_at) AS at FROM records r JOIN prompts p ON p.id=r.prompt_id WHERE r.workflow_id=?`)
      .get(id) as { at: number | null };
    db.prepare("UPDATE workflows SET last_seen_at=MAX(last_seen_at,?), updated_at=MAX(updated_at+1,?) WHERE id=?")
      .run(latest.at ?? at, at, id);
  };
  const currentEvidence = (id: number, task: string, turn: string, at: number) => db.prepare(`SELECT 1 FROM records r
      JOIN prompts p ON p.id=r.prompt_id WHERE r.workflow_id=? AND p.codex_task_id=? AND p.turn_id=?
      AND p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=?`).get(id,task,turn,at,at-WORKFLOW_WINDOW_MS,at);
  const controlled = (row: WorkflowRow, at: number) => row.state === "active" && row.suppression === "none" &&
    row.recommendation_silenced_by === null && (row.cooldown_until === null || row.cooldown_until <= at);
  /** Queues a recommendation for the turn that brought a group to the pace; an unclaimed one already queued serves this turn. */
  const queue = (id: number, source: string, enabled: boolean, task: string, turn: string) => {
    const at=options.now(), row=workflowRow(id);
    if (!enabled || !row || !controlled(row,at) || !meetsCurrentThreshold(countsFor(id,at)) || !currentEvidence(id,task,turn,at)) return false;
    if (db.prepare("SELECT 1 FROM dispatches WHERE workflow_id=? AND state='dispatching'").get(id)) return false;
    if (db.prepare("SELECT 1 FROM dispatches WHERE workflow_id=? AND state IN ('pending','blocked')").get(id)) return true;
    db.prepare(`INSERT INTO dispatches(workflow_id,triggered_codex_task_id,trigger_source,state,prompt_template_version,created_at)
      VALUES(?,?,?,'pending',1,?)`).run(id,task,source,at);
    return true;
  };

  /**
   * The in-turn check for a new record: groups it would bring to the pace, alone or together with
   * similar records not yet in any group (records since the last daily regroup, or ones it left
   * alone), found by a local keyword search. Codex confirms which of them are the same work.
   */
  const nearCheck = (recordId: number, summary: WorkSummary, task: string, at: number): NearCheck | null => {
    // Unsorted records join the check only until today's regroup has finished; after it they were sorted on purpose.
    const sortedToday = meta("regroup_applied_day") === localDay(at);
    const pending = sortedToday ? [] : (db.prepare(`SELECT r.id, r.summary_json, p.codex_task_id, p.occurred_at FROM records r JOIN prompts p ON p.id=r.prompt_id
      WHERE r.workflow_id IS NULL AND r.id != ? AND p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=? ORDER BY p.occurred_at, r.id`)
      .all(recordId, at, at-WORKFLOW_WINDOW_MS, at) as Array<{ id: number; summary_json: string; codex_task_id: string; occurred_at: number }>)
      .map(row => ({ ...row, summary: parseSummary(row.summary_json) }));
    const groups = (db.prepare("SELECT * FROM workflows WHERE state='active' ORDER BY id").all() as WorkflowRow[])
      .filter(row => controlled(row, at)).map(row => ({ row, members: membersFor(row.id, at) })).filter(group => group.members.length);
    const memberSummaries = groups.flatMap(group => group.members.map(member => parseSummary(member.summary_json)));
    const index = keywordIndex([summary, ...pending.map(row => row.summary), ...memberSummaries]);
    const shortlist = pending.map((row, i) => ({ row, score: index.similarity(0, 1 + i) }))
      .filter(item => item.score >= NEAR_CHECK_MIN_SIMILARITY).sort((a, b) => b.score - a.score).slice(0, NEAR_CHECK_UNSORTED_CAP).map(item => item.row);
    const meets = (count: number, tasks: Set<string>) => meetsCurrentThreshold({ episode_count: count, task_count: new Set([...tasks, task]).size });
    const shortTasks = new Set(shortlist.map(row => row.codex_task_id));
    let offset = 1 + pending.length;
    const near: Array<{ card: GroupCard; direct: boolean; score: number }> = [];
    for (const group of groups) {
      const scores = group.members.map((_, i) => index.similarity(0, offset + i));
      offset += group.members.length;
      const tasks = new Set(group.members.map(member => member.codex_task_id));
      const direct = meets(group.members.length + 1, tasks);
      const score = Math.max(0, ...scores);
      const withUnsorted = shortlist.length > 0 && score >= NEAR_CHECK_MIN_SIMILARITY &&
        meets(group.members.length + 1 + shortlist.length, new Set([...tasks, ...shortTasks]));
      if (direct || withUnsorted) near.push({ card: cardOf(group.row, at), direct, score });
    }
    near.sort((a, b) => Number(b.direct) - Number(a.direct) || b.score - a.score || b.card.size - a.card.size);
    const cards = near.slice(0, NEAR_CHECK_GROUP_CAP);
    const canStartGroup = shortlist.length > 0 && meets(1 + shortlist.length, shortTasks);
    const needsUnsorted = canStartGroup || cards.some(item => !item.direct);
    if (!cards.length && !canStartGroup) return null;
    return { cards: cards.map(item => item.card), canStartGroup,
      unsorted: needsUnsorted ? shortlist.map(row => ({ id: row.id, day: localDay(row.occurred_at), summary: row.summary })) : [] };
  };

  const addRecordOnce = async (value: WorkRecordInput, readControls: () => Promise<ObservationControls>, withCheck: boolean) => {
    if (!workSummarySchema.safeParse(value.summary).success || hasPromptExcerpt(value.summary, value.prompt)) throw new StorageError("DB_UNAVAILABLE");
    if (!(await readControls()).detectionEnabled || closed) return undefined;
    value = { ...value, expires_at: Math.min(value.expires_at, value.occurred_at + WORKFLOW_WINDOW_MS) };
    if (value.expires_at <= options.now()) return undefined;
    const controls = await readControls();
    if (!controls.detectionEnabled || closed || value.expires_at <= options.now()) return undefined;
    cleanup();
    return transaction((): AddRecordResult => {
      const existing = db.prepare(`SELECT r.id FROM prompts p JOIN records r ON r.prompt_id=p.id
        WHERE p.codex_task_id = ? AND p.turn_id = ? AND p.message_id = ''`).get(value.codex_task_id, value.turn_id) as { id: number } | undefined;
      if (existing) return { record_id: existing.id, created: false, near: null };
      if (value.source === "realtime" && value.workspace_path) {
        const linked = db.prepare(`SELECT r.id, p.workspace_path, p.body FROM prompts p JOIN records r ON r.prompt_id = p.id
          WHERE p.codex_task_id = ? AND p.source = 'realtime' AND p.expires_at > ? ORDER BY p.id DESC`)
          .all(value.codex_task_id, options.now()) as Array<{ id: number; workspace_path: string | null; body: string }>;
        for (const prior of linked) {
          if (!prior.workspace_path || workspaceKey(prior.workspace_path) !== workspaceKey(value.workspace_path)) continue;
          if (prior.body === value.prompt) {
            return { record_id: prior.id, created: false, near: null };
          }
        }
      }
      const promptId = Number(db.prepare(`INSERT INTO prompts
        (codex_task_id, turn_id, message_id, source, occurred_at, expires_at, workspace_path, body)
        VALUES (?, ?, '', ?, ?, ?, ?, ?)`)
        .run(value.codex_task_id, value.turn_id, value.source, value.occurred_at, value.expires_at,
          value.workspace_path ?? null, value.prompt).lastInsertRowid);
      const recordId = Number(db.prepare("INSERT INTO records (prompt_id, summary_json, workflow_id, created_at) VALUES (?, ?, NULL, ?)")
        .run(promptId, JSON.stringify(value.summary), options.now()).lastInsertRowid);
      nextCleanupAt = Math.min(nextCleanupAt, value.expires_at);
      return { record_id: recordId, created: true,
        near: withCheck && controls.recommendationEnabled ? nearCheck(recordId, value.summary, value.codex_task_id, options.now()) : null };
    });
  };

  /** Applies the in-turn check: this record, and the listed earlier records still in no group, join the group (or a new one). */
  const assignOnce = async (value: { recordId: number; workflowId: number | "new"; also?: number[]; codexTaskId: string; turnId: string }, readControls: () => Promise<ObservationControls>) => {
    const controls = await readControls();
    if (!controls.detectionEnabled || closed) return { assigned: false, queued: false };
    return transaction(() => {
      const at = options.now();
      const record = db.prepare(`SELECT r.id, r.summary_json FROM records r JOIN prompts p ON p.id=r.prompt_id
        WHERE r.id=? AND p.codex_task_id=? AND p.turn_id=? AND p.expires_at>?`).get(value.recordId, value.codexTaskId, value.turnId, at) as { id: number; summary_json: string } | undefined;
      if (!record) return { assigned: false, queued: false };
      const also = (value.also ?? []).filter(id => id !== value.recordId && db.prepare(`SELECT 1 FROM records r JOIN prompts p ON p.id=r.prompt_id
        WHERE r.id=? AND r.workflow_id IS NULL AND p.expires_at>? AND p.occurred_at>?`).get(id, at, at-WORKFLOW_WINDOW_MS));
      let workflowId: number;
      if (value.workflowId === "new") {
        if (!also.length) return { assigned: false, queued: false };
        const summary = parseSummary(record.summary_json);
        workflowId = Number(db.prepare(`INSERT INTO workflows (state, prototype_json, last_seen_at, suppression, created_at, updated_at)
          VALUES ('active', ?, ?, 'none', ?, ?)`).run(JSON.stringify({ name: summary.goal.slice(0, 120), definition: summaryText(summary).slice(0, 600) }), at, at, at).lastInsertRowid);
      } else {
        workflowId = value.workflowId;
        if (workflowRow(workflowId)?.state !== "active") return { assigned: false, queued: false };
      }
      for (const id of [value.recordId, ...also]) db.prepare("UPDATE records SET workflow_id=? WHERE id=?").run(workflowId, id);
      touchWorkflow(workflowId, at);
      nextCleanupAt = 0;
      return { assigned: true, queued: queue(workflowId, "realtime", controls.recommendationEnabled, value.codexTaskId, value.turnId) };
    });
  };

  const regroupSnapshot = (day: string, cap: number): RegroupSnapshot | undefined => {
    const at = options.now();
    const due = meta("regroup_attempt_day") !== day && db.prepare("SELECT 1 FROM records WHERE id > ?")
      .get(Number(meta("regroup_done_record_id") ?? 0));
    if (!due) return undefined;
    const previousAttemptDay = meta("regroup_attempt_day");
    setMeta("regroup_attempt_day", day);
    const rows = db.prepare(`SELECT r.id, r.summary_json, r.workflow_id, p.codex_task_id, p.occurred_at FROM records r
      JOIN prompts p ON p.id=r.prompt_id LEFT JOIN workflows w ON w.id=r.workflow_id
      WHERE p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=? AND (r.workflow_id IS NULL OR w.state='active')
      ORDER BY p.occurred_at, r.id`).all(at, at-WORKFLOW_WINDOW_MS, at) as Array<{ id: number; summary_json: string;
        workflow_id: number | null; codex_task_id: string; occurred_at: number }>;
    const chats = new Map<string, string>();
    const records: GroupRecord[] = rows.map(row => {
      if (!chats.has(row.codex_task_id)) chats.set(row.codex_task_id, `c${chats.size + 1}`);
      return { id: row.id, day: localDay(row.occurred_at), chat: chats.get(row.codex_task_id)!, summary: parseSummary(row.summary_json), workflowId: row.workflow_id };
    });
    const cards = new Map<number, GroupCard>();
    for (const id of new Set(records.map(record => record.workflowId).filter((id): id is number => id !== null))) cards.set(id, cardOf(workflowRow(id)!, at));
    const input = selectRegroupInput(records, cards, cap);
    const membership = new Map<number, number[]>();
    for (const record of input.records) if (record.workflowId !== null) membership.set(record.workflowId, [...membership.get(record.workflowId) ?? [], record.id]);
    const maxRecordId = Number((db.prepare("SELECT MAX(id) AS id FROM records").get() as { id: number | null }).id ?? 0);
    // Every new record already left the window: nothing to regroup.
    if (!input.records.length) { setMeta("regroup_done_record_id", String(maxRecordId)); return undefined; }
    return { token: randomUUID(), day, previousAttemptDay, maxRecordId, input, membership };
  };

  const applyRegroupOnce = (snapshot: RegroupSnapshot, groups: RegroupGroup[]): RegroupOutcome => transaction(() => {
    const at = options.now();
    if (meta("regroup_attempt_day") !== snapshot.day) return { status: "stale" };
    // A recommendation in flight keeps the groups it was built from; try again on a later turn.
    if (db.prepare("SELECT 1 FROM dispatches WHERE state='dispatching'").get()) {
      setMeta("regroup_attempt_day", snapshot.previousAttemptDay);
      return { status: "deferred" };
    }
    const live = new Set((db.prepare(`SELECT r.id FROM records r JOIN prompts p ON p.id=r.prompt_id LEFT JOIN workflows w ON w.id=r.workflow_id
      WHERE p.expires_at>? AND (r.workflow_id IS NULL OR w.state='active')`).all(at) as Array<{ id: number }>).map(row => row.id));
    const inputIds = snapshot.input.records.map(record => record.id).filter(id => live.has(id));
    const activeCard = (id: number | null) => id !== null && workflowRow(id)?.state === "active" ? id : null;
    const fresh = groups.map(group => ({ ...group, card: activeCard(group.card), members: group.members.filter(id => live.has(id)) }))
      .filter(group => group.members.length);
    const ids = carryOverIds(snapshot.membership, fresh);
    const affected = new Set<number>(snapshot.membership.keys());
    const clear = db.prepare("UPDATE records SET workflow_id=NULL WHERE id=?");
    for (const id of inputIds) clear.run(id);
    const assign = db.prepare("UPDATE records SET workflow_id=? WHERE id=?");
    fresh.forEach((group, index) => {
      let id = activeCard(ids[index] ?? null);
      const card = JSON.stringify({ name: group.name, definition: group.definition });
      if (id === null) {
        id = Number(db.prepare(`INSERT INTO workflows (state, prototype_json, last_seen_at, suppression, created_at, updated_at)
          VALUES ('active', ?, ?, 'none', ?, ?)`).run(card, at, at, at).lastInsertRowid);
      } else db.prepare("UPDATE workflows SET prototype_json=?, updated_at=MAX(updated_at+1,?) WHERE id=?").run(card, at, id);
      for (const member of group.members) assign.run(id, member);
      // Feedback and recommendation history follow the work: a group holding at least half of an
      // earlier group's records keeps that group's restrictions.
      const target = workflowRow(id)!;
      for (const sourceId of inheritedFrom(snapshot.membership, group.members)) {
        const source = sourceId === id ? undefined : workflowRow(sourceId);
        if (!source) continue;
        const suppressed = source.suppression === "permanent" && (target.suppression !== "permanent" ||
          (target.suppression_reason === "covered" && source.suppression_reason === "user"));
        if (suppressed) Object.assign(target, { suppression: "permanent", suppression_reason: source.suppression_reason, muted_at: source.muted_at ?? at });
        target.cooldown_until = Math.max(target.cooldown_until ?? 0, source.cooldown_until ?? 0) || null;
        target.recommendation_silenced_by ??= source.recommendation_silenced_by;
      }
      db.prepare(`UPDATE workflows SET suppression=?, suppression_reason=?, muted_at=?, cooldown_until=?, recommendation_silenced_by=? WHERE id=?`)
        .run(target.suppression, target.suppression_reason, target.muted_at, target.cooldown_until, target.recommendation_silenced_by, id);
      affected.add(id);
    });
    for (const id of affected) touchWorkflow(id, at);
    setMeta("regroup_done_record_id", String(snapshot.maxRecordId));
    setMeta("regroup_applied_day", snapshot.day);
    nextCleanupAt = 0;
    const grouped = fresh.reduce((sum, group) => sum + group.members.length, 0);
    return { status: "applied", groups: fresh.length, grouped, ungrouped: inputIds.length - grouped };
  });

  const claimOnce = (value: { codexTaskId: string; turnId: string; cwd: string; claimedAt: number; recommendation?: "web" }) => {
    cleanup();
    nextCleanupAt = 0;
    return transaction((): DispatchClaim | undefined => {
      if (db.prepare(`SELECT 1 FROM dispatch_turn_receipts
        WHERE codex_task_id = ? AND turn_id = ? AND claimed_at > ?`)
        .get(value.codexTaskId, value.turnId, options.now() - WORKFLOW_WINDOW_MS)) return undefined;
      db.prepare(`UPDATE dispatches SET state = 'cancelled', finished_at = ?
        WHERE state IN ('pending', 'blocked') AND workflow_id IN (
          SELECT id FROM workflows WHERE state != 'active' OR suppression != 'none' OR recommendation_silenced_by IS NOT NULL OR (cooldown_until IS NOT NULL AND cooldown_until > ?)
        )`).run(value.claimedAt, value.claimedAt);
      const now = options.now();
      const rows = db.prepare(`SELECT d.id, d.workflow_id, d.created_at, d.trigger_source, d.blocked_reason, w.prototype_json
        FROM dispatches d JOIN workflows w ON w.id = d.workflow_id
        WHERE d.state IN ('pending', 'blocked')
          AND w.state = 'active' AND w.suppression = 'none' AND w.recommendation_silenced_by IS NULL
          AND (w.cooldown_until IS NULL OR w.cooldown_until <= ?)
          AND NOT EXISTS (SELECT 1 FROM dispatches failed WHERE failed.workflow_id = d.workflow_id
            AND failed.error_code IN (${RETRYABLE_DISPATCH_ERRORS_SQL}) AND failed.finished_at > ?)
          AND (SELECT COUNT(*) FROM dispatches failed WHERE failed.workflow_id = d.workflow_id
            AND failed.error_code IN (${RETRYABLE_DISPATCH_ERRORS_SQL}) AND failed.finished_at > ?) < 3
          AND EXISTS (SELECT 1 FROM records r JOIN prompts p ON p.id = r.prompt_id
            WHERE p.codex_task_id = ? AND p.turn_id = ? AND r.workflow_id = d.workflow_id
              AND p.expires_at > ? AND p.occurred_at > ? AND p.occurred_at <= ?)
        ORDER BY d.created_at, d.id`)
        .all(value.claimedAt, value.claimedAt - 300_000, value.claimedAt - 3_600_000,
          value.codexTaskId, value.turnId, now, now - WORKFLOW_WINDOW_MS, now) as Array<{
          id: number; workflow_id: number; created_at: number; trigger_source: "realtime" | "history";
          blocked_reason: string | null; prototype_json: string }>;
      const row = rows.find(row => meetsCurrentThreshold(countsFor(row.workflow_id, now)));
      if (!row) return undefined;
      const parsedCard = groupCardSchema.safeParse((() => {
        try { return JSON.parse(row.prototype_json); } catch { return undefined; }
      })());
      if (!parsedCard.success) {
        db.prepare(`UPDATE dispatches SET state = 'failed', error_code = 'dispatch_payload_invalid', finished_at = ?
          WHERE id = ? AND state IN ('pending', 'blocked')`).run(value.claimedAt, row.id);
        return undefined;
      }
      const claimed = db.prepare(`UPDATE dispatches SET state = 'dispatching', claimed_codex_task_id = ?,
          claimed_turn_id = ?, claimed_at = ?, finished_at = NULL, error_code = NULL
        WHERE id = ? AND state IN ('pending', 'blocked')`)
        .run(value.codexTaskId, value.turnId, value.claimedAt, row.id).changes === 1;
      if (!claimed) return undefined;
      db.prepare(`INSERT OR REPLACE INTO dispatch_turn_receipts (codex_task_id, turn_id, claimed_at)
        VALUES (?, ?, ?)`).run(value.codexTaskId, value.turnId, value.claimedAt);
      const recommendationId = value.recommendation === "web" ? randomUUID() : undefined;
      if (recommendationId) db.prepare(`INSERT INTO recommendation_requests (id,dispatch_id,cwd,prototype_json)
        VALUES (?,?,?,?)`).run(recommendationId,row.id,value.cwd,row.prototype_json);
      const counts = countsFor(row.workflow_id, now);
      return {
        id: row.id,
        ...(recommendationId ? { recommendation_id: recommendationId } : {}),
        workflow_id: row.workflow_id,
        created_at: row.created_at,
        confirmation_episode_count: counts.episode_count,
        confirmation_task_count: counts.task_count,
        trigger_source: row.trigger_source,
        blocked_before: row.blocked_reason !== null,
        prototype: parsedCard.data,
        examples: cardExamples(membersFor(row.workflow_id, now)).map(member => parseSummary(member.summary_json)),
      };
    });
  };

  type FinalEligibilityRow = {
    workflow_id: number;
    state: string;
    suppression: string;
    recommendation_silenced_by: string | null;
    cooldown_until: number | null;
    blocked_reason: string | null;
    prototype_json: string;
  };
  const finalRow = (dispatchId: number, codexTaskId: string, turnId: string) => db.prepare(`SELECT d.workflow_id,
      d.blocked_reason, w.state, w.prototype_json, w.suppression, w.cooldown_until, w.recommendation_silenced_by
    FROM dispatches d JOIN workflows w ON w.id = d.workflow_id
    WHERE d.id = ? AND d.state = 'dispatching' AND d.claimed_codex_task_id = ? AND d.claimed_turn_id = ?`)
    .get(dispatchId, codexTaskId, turnId) as FinalEligibilityRow | undefined;
  const finallyEligible = (row: FinalEligibilityRow | undefined, at: number, dispatchEnabled: () => boolean) =>
    dispatchEnabled() && row?.state === "active" && meetsCurrentThreshold(countsFor(row.workflow_id, Math.max(at, options.now()))) && row.suppression === "none" && row.recommendation_silenced_by === null &&
    (row.cooldown_until === null || row.cooldown_until <= at);

  const failOnce = (value: { dispatchId: number; codexTaskId: string; turnId: string; errorCode: string; finishedAt: number }) => {
    nextCleanupAt = 0;
    try {
      return db.prepare(`UPDATE dispatches SET state = 'failed', error_code = ?, finished_at = ?
        WHERE id = ? AND state = 'dispatching' AND claimed_codex_task_id = ? AND claimed_turn_id = ?`)
        .run(value.errorCode, value.finishedAt, value.dispatchId, value.codexTaskId, value.turnId).changes === 1;
    } catch (error) {
      throw new StorageError(storageCode(error));
    }
  };

  const completeOnce = (value: {
    dispatchId: number;
    codexTaskId: string;
    turnId: string;
    cwd: string;
    finishedAt: number;
    dispatchEnabled: boolean;
    recommendation: { id: string; count: number; baselineSkill?: string };
  }) => {
    nextCleanupAt = 0;
    return transaction(() => {
      const row = finalRow(value.dispatchId, value.codexTaskId, value.turnId);
      const frozen = db.prepare(`SELECT r.prototype_json,d.claimed_at FROM recommendation_requests r
        JOIN dispatches d ON d.id=r.dispatch_id WHERE r.id=? AND r.dispatch_id=? AND r.cwd=? AND r.completed_at IS NULL`)
        .get(value.recommendation.id,value.dispatchId,value.cwd) as {prototype_json:string;claimed_at:number} | undefined;
      if (frozen && frozen.claimed_at <= Math.max(value.finishedAt,options.now())-WEB_RECOMMENDATION_TIMEOUT_MS) {
        failOnce({...value,errorCode:"dispatch_interrupted"});
        return false;
      }
      const eligible = finallyEligible(row, value.finishedAt, () => value.dispatchEnabled) && row &&
        currentEvidence(row.workflow_id,value.codexTaskId,value.turnId,Math.max(value.finishedAt,options.now())) &&
        (!value.recommendation || frozen?.prototype_json === row.prototype_json);
      if (!eligible || !row) {
        db.prepare(`UPDATE dispatches SET state = 'cancelled', finished_at = ?
          WHERE id = ? AND state = 'dispatching' AND claimed_codex_task_id = ? AND claimed_turn_id = ?`)
          .run(value.finishedAt, value.dispatchId, value.codexTaskId, value.turnId);
        return false;
      }
      const changed = db.prepare(`UPDATE dispatches SET state = 'dispatched', finished_at = ?
        WHERE id = ? AND state = 'dispatching' AND claimed_codex_task_id = ? AND claimed_turn_id = ?`)
        .run(value.finishedAt, value.dispatchId, value.codexTaskId, value.turnId).changes === 1;
      if (changed) {
        db.prepare("UPDATE recommendation_requests SET completed_at=?,recommendation_count=? WHERE id=?")
          .run(value.finishedAt,value.recommendation.count,value.recommendation.id);
        if (value.recommendation?.baselineSkill) {
          db.prepare("UPDATE workflows SET recommendation_silenced_by=?,updated_at=MAX(updated_at+1,?) WHERE id=?")
            .run(value.recommendation.baselineSkill,value.finishedAt,row.workflow_id);
        } else {
          db.prepare("UPDATE workflows SET cooldown_until = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
            .run(value.finishedAt + WORKFLOW_WINDOW_MS, value.finishedAt, row.workflow_id);
        }
      }
      return changed;
    });
  };

  const relevantWorkflowIds = (codexTaskId: string, changedAt: number) => {
    const at = options.now(), since = Math.max(changedAt, at) - WORKFLOW_WINDOW_MS;
    return (db.prepare(`SELECT DISTINCT w.id
      FROM workflows w
      WHERE w.state != 'invalidated' AND (
        EXISTS (SELECT 1 FROM records r JOIN prompts p ON p.id=r.prompt_id
          WHERE r.workflow_id = w.id AND p.codex_task_id = ? AND p.expires_at > ? AND p.occurred_at > ? AND p.occurred_at <= ?)
        OR EXISTS (SELECT 1 FROM dispatches d
          WHERE d.workflow_id = w.id AND (d.claimed_codex_task_id = ? OR d.triggered_codex_task_id = ?) AND d.created_at > ?)
      ) ORDER BY w.id`)
      .all(codexTaskId, at, since, at, codexTaskId, codexTaskId, since) as Array<{ id: number }>).map(({ id }) => id);
  };

  const applyFeedbackOnce = (value: { action: WorkflowFeedback; codexTaskId: string; workflowId?: number; dispatchId?: number; changedAt: number }) => {
    cleanup();
    nextCleanupAt = 0;
    return transaction((): boolean | "user_refusal" | "not_covered" => {
      let candidates = relevantWorkflowIds(value.codexTaskId, value.changedAt);
      if (value.workflowId !== undefined) candidates = candidates.filter((id) => id === value.workflowId);
      if (value.dispatchId !== undefined) {
        const dispatch = db.prepare(`SELECT d.workflow_id FROM dispatches d
            WHERE d.id = ? AND d.created_at > ? AND (d.claimed_codex_task_id = ? OR d.triggered_codex_task_id = ?)`)
          .get(value.dispatchId, Math.max(value.changedAt, options.now()) - WORKFLOW_WINDOW_MS, value.codexTaskId, value.codexTaskId) as { workflow_id: number } | undefined;
        candidates = dispatch ? candidates.filter((id) => id === dispatch.workflow_id) : [];
      }
      if (candidates.length !== 1) return false;
      const workflowId = candidates[0]!;
      if (value.action === "cover" || value.action === "reopen_covered") {
        const row = db.prepare("SELECT suppression, suppression_reason FROM workflows WHERE id = ?").get(workflowId)!;
        const outcome = row.suppression === "permanent" && row.suppression_reason !== "covered" ? "user_refusal" :
          value.action === "reopen_covered" && (row.suppression !== "permanent" || row.suppression_reason !== "covered") ? "not_covered" : undefined;
        if (outcome) return outcome;
      }
      if (value.action === "cooldown") {
        db.prepare("UPDATE workflows SET cooldown_until = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(value.changedAt + WORKFLOW_WINDOW_MS, value.changedAt, workflowId);
      } else if (value.action === "suppress") {
        db.prepare("UPDATE workflows SET suppression = 'permanent', suppression_reason = 'user', muted_at = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(value.changedAt, value.changedAt, workflowId);
      } else if (value.action === "cover") {
        db.prepare("UPDATE workflows SET suppression = 'permanent', suppression_reason = 'covered', muted_at = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(value.changedAt, value.changedAt, workflowId);
      } else if (value.action === "reopen_covered") {
        db.prepare("UPDATE workflows SET suppression = 'none', suppression_reason = NULL, muted_at = NULL, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(value.changedAt, workflowId);
      } else {
        db.prepare("UPDATE workflows SET state = 'invalidated', invalidated_at = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(value.changedAt, value.changedAt, workflowId);
      }
      if (value.action !== "reopen_covered") db.prepare("UPDATE dispatches SET state = 'cancelled', finished_at = ? WHERE workflow_id = ? AND state IN ('pending', 'blocked', 'dispatching')")
        .run(value.changedAt, workflowId);
      return true;
    });
  };

  return {
    async addRecord(value, readControls, options = { nearCheck: true }) {
      return withBusyRetry(() => addRecordOnce(value, readControls, options.nearCheck));
    },
    async assignToGroup(value, readControls) {
      return withBusyRetry(() => assignOnce(value, readControls));
    },
    async regroupDue(day) {
      cleanup();
      return withBusyRetry(() => meta("regroup_attempt_day") !== day &&
        !!db.prepare("SELECT 1 FROM records WHERE id > ?").get(Number(meta("regroup_done_record_id") ?? 0)));
    },
    async beginRegroup(day, cap = REGROUP_RECORD_CAP) {
      cleanup();
      return withBusyRetry(() => transaction(() => regroupSnapshot(day, cap)));
    },
    async releaseFailedRegroup(snapshot) {
      await withBusyRetry(() => transaction(() => {
        if (meta("regroup_attempt_day") !== snapshot.day) return;
        const [day, count] = (meta("regroup_failures") ?? "").split(":");
        const failures = day === snapshot.day ? Number(count) + 1 : 1;
        setMeta("regroup_failures", `${snapshot.day}:${failures}`);
        if (failures < REGROUP_ATTEMPTS_PER_DAY) setMeta("regroup_attempt_day", snapshot.previousAttemptDay);
      }));
    },
    async applyRegroup(snapshot, groups) {
      return withBusyRetry(() => applyRegroupOnce(snapshot, groups));
    },
    async applyWorkflowFeedback(value) {
      return withBusyRetry(() => applyFeedbackOnce(value));
    },
    async cancelOpenDispatches(finishedAt) {
      await withBusyRetry(() => {
        nextCleanupAt = 0;
        db.prepare("UPDATE dispatches SET state = 'cancelled', finished_at = ? WHERE state IN ('pending', 'blocked', 'dispatching')").run(finishedAt);
      });
    },
    async claimDispatch(value) {
      return withBusyRetry(() => claimOnce(value));
    },
    async failDispatch(value) {
      return withBusyRetry(() => failOnce(value));
    },
    async interruptRecommendation(value) {
      await withBusyRetry(() => {
        nextCleanupAt = 0;
        db.prepare(`UPDATE dispatches SET state='failed',error_code='dispatch_interrupted',finished_at=?
          WHERE state='dispatching' AND claimed_codex_task_id=? AND claimed_turn_id=?
          AND EXISTS (SELECT 1 FROM recommendation_requests r WHERE r.dispatch_id=dispatches.id)`)
          .run(value.finishedAt,value.codexTaskId,value.turnId);
      });
    },
    async finishRecommendation(value) {
      const { finishedAt: _finishedAt, dispatchEnabled: _dispatchEnabled, ...input } = value;
      if (!finishRecommendationSchema.safeParse(input).success) return false;
      return withBusyRetry(async () => {
        const enabled = await value.dispatchEnabled();
        // Do not run best-effort cleanup here: its swallowed busy wait would hide
        // contention from the bounded retry that refreshes the live switches.
        const request = db.prepare(`SELECT r.dispatch_id,r.cwd,d.claimed_codex_task_id,d.claimed_turn_id,d.claimed_at
          FROM recommendation_requests r JOIN dispatches d ON d.id=r.dispatch_id
          WHERE r.id=? AND r.completed_at IS NULL AND d.state='dispatching'`).get(value.recommendation_id) as {
            dispatch_id:number;cwd:string;claimed_codex_task_id:string;claimed_turn_id:string;claimed_at:number;
          } | undefined;
        if (!request) return false;
        const bound = {dispatchId:request.dispatch_id,codexTaskId:request.claimed_codex_task_id,
          turnId:request.claimed_turn_id,finishedAt:value.finishedAt};
        if (request.claimed_at <= Math.max(value.finishedAt,options.now())-WEB_RECOMMENDATION_TIMEOUT_MS) {
          failOnce({...bound,errorCode:"dispatch_interrupted"});
          return false;
        }
        if (value.status === "unavailable") return failOnce({...bound,errorCode:`search_unavailable:${value.unavailable_reason}`});
        return completeOnce({...bound,cwd:request.cwd,dispatchEnabled:enabled,
          recommendation:value.status === "no_improvement"
            ? {id:value.recommendation_id,count:0,baselineSkill:value.baseline_skill}
            : {id:value.recommendation_id,count:value.recommendation_count}});
      });
    },
    async retryUnverifiedDispatch(dispatchId, at) {
      return withBusyRetry(() => transaction(() => {
        const row = db.prepare(`SELECT d.workflow_id, d.trigger_source FROM dispatches d
          JOIN workflows w ON w.id = d.workflow_id
          WHERE d.id = ? AND d.state = 'dispatched' AND w.state = 'active' AND w.suppression = 'none' AND w.recommendation_silenced_by IS NULL
          AND NOT EXISTS (SELECT 1 FROM dispatch_search_receipts r WHERE r.dispatch_id = d.id)
          AND NOT EXISTS (SELECT 1 FROM recommendation_requests r WHERE r.dispatch_id=d.id AND r.completed_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM dispatches newer WHERE newer.workflow_id = d.workflow_id AND newer.id > d.id)`)
          .get(dispatchId) as { workflow_id: number; trigger_source: string } | undefined;
        if (!row || !meetsCurrentThreshold(countsFor(row.workflow_id, Math.max(at, options.now())))) return false;
        db.prepare("UPDATE workflows SET cooldown_until = NULL, updated_at = MAX(updated_at + 1, ?) WHERE id = ?")
          .run(at, row.workflow_id);
        db.prepare(`INSERT INTO dispatches (workflow_id, trigger_source, state, prompt_template_version, created_at)
          VALUES (?, ?, 'pending', 1, ?)`).run(row.workflow_id, row.trigger_source, at);
        nextCleanupAt = 0;
        return true;
      }));
    },
    async getStatusCounts() {
      cleanup();
      const now = options.now();
      return withBusyRetry(() => {
        const live = `SELECT 1 FROM records r JOIN prompts p ON p.id=r.prompt_id
          WHERE r.workflow_id = workflows.id AND p.expires_at > ? AND p.occurred_at > ? AND p.occurred_at <= ?`;
        const workflows = db.prepare(`SELECT
            SUM(CASE WHEN state = 'active' AND EXISTS (${live}) THEN 1 ELSE 0 END) AS groups,
            SUM(CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN 1 ELSE 0 END) AS cooldown,
            SUM(CASE WHEN suppression = 'permanent' OR recommendation_silenced_by IS NOT NULL THEN 1 ELSE 0 END) AS suppressed,
            SUM(CASE WHEN state = 'invalidated' AND last_seen_at > ? THEN 1 ELSE 0 END) AS invalidated
          FROM workflows`).get(now, now - WORKFLOW_WINDOW_MS, now, now, now - WORKFLOW_WINDOW_MS) as {
            groups: number | null; cooldown: number | null; suppressed: number | null; invalidated: number | null };
        const dispatches = db.prepare(`SELECT
            SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) AS blocked
          FROM dispatches`).get() as { pending: number | null; blocked: number | null };
        const records = db.prepare(`SELECT COUNT(*) AS n FROM records r JOIN prompts p ON p.id=r.prompt_id
          WHERE p.expires_at>? AND p.occurred_at>? AND p.occurred_at<=?`).get(now, now-WORKFLOW_WINDOW_MS, now) as { n: number };
        return {
          records: records.n,
          groups: workflows.groups ?? 0,
          pending: dispatches.pending ?? 0,
          blocked: dispatches.blocked ?? 0,
          cooldown: workflows.cooldown ?? 0,
          suppressed: workflows.suppressed ?? 0,
          invalidated: workflows.invalidated ?? 0,
        };
      });
    },
    isOpen() { return !closed && opened !== undefined; },
    ensureOpen() {
      if (closed) throw new StorageError("DB_UNAVAILABLE");
      opened ??= openOnce();
    },
    release() {
      if (closed || !opened) return;
      opened.close();
      opened = undefined;
    },
    close() {
      if (closed) return;
      closed = true;
      opened?.close();
      opened = undefined;
    }
  };
}
