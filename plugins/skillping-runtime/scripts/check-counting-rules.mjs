import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const runtime = path.resolve(import.meta.dirname, "..");
const dist = process.env.SKILLPING_COUNTING_DIST ?? path.join(runtime, "dist");
const { openConfigStore, RECOMMENDATION_PACES, pauseEndsAt, describeTime } = await import(pathToFileURL(path.join(dist, "config.js")));
const { openStorage, meetsThreshold } = await import(pathToFileURL(path.join(dist, "storage.js")));
const { createScoutEngine, releaseIdleStorage, waitForBackgroundWork } = await import(pathToFileURL(path.join(dist, "engine.js")));
const NOW = 1_792_454_400_000;
const WINDOW = 30 * 24 * 60 * 60 * 1000;
const requirements = { eager: [3, 2], balanced: [5, 3], cautious: [8, 4] };
const summary = { goal: "Implement an approved design and verify the program", method: "Inspect dependencies, implement changes, check expected behavior",
  output: "Verified implementation", conditions: "Approved design and runnable code" };
const card = JSON.stringify({ name: "Implement approved designs", definition: "Implement an approved design and verify it" });

async function fixture(t, pace = "eager") {
  const root = await mkdtemp(path.join(tmpdir(), "skillping-counting-"));
  let now = NOW;
  const filename = path.join(root, "scout.sqlite");
  const store = await openStorage({ filename, now: () => now, recommendationPace: () => pace });
  const db = new DatabaseSync(filename);
  const engines = [];
  t.after(async () => {
    for (const engine of engines) { await waitForBackgroundWork(engine); await releaseIdleStorage(engine); }
    if (db.isOpen) db.close();
    store.close();
    assert.equal(path.dirname(root), path.resolve(tmpdir()), "FIXTURE: temporary data parent");
    assert.ok(path.basename(root).startsWith("skillping-counting-"), "FIXTURE: temporary data prefix");
    await rm(root, { recursive: true, force: true });
  });
  const seed = () => Number(db.prepare(`INSERT INTO workflows (state,prototype_json,last_seen_at,suppression,created_at,updated_at)
    VALUES('active',?,?,'none',?,?)`).run(card, now, now, now).lastInsertRowid);
  seed();
  const controls = async () => ({ detectionEnabled: true, recommendationEnabled: true });
  const record = (turn, task = "task-1", overrides = {}) => ({
    codex_task_id: task, turn_id: turn, source: "realtime", occurred_at: now,
    expires_at: now + WINDOW, workspace_path: "E:/fixture/workspace", prompt: `Requested operation ${turn}`, summary, ...overrides
  });
  // A record joins a group the way the in-turn check does: in its own turn, which may queue a recommendation.
  const save = async (value, readControls = controls, workflowId = 1) => {
    const result = await store.addRecord(value, readControls);
    if (!result) return undefined;
    if (result.created) await store.assignToGroup({ recordId: result.record_id, workflowId, codexTaskId: value.codex_task_id, turnId: value.turn_id }, readControls);
    return result;
  };
  const pending = () => Number(db.prepare("SELECT COUNT(*) AS n FROM dispatches WHERE state='pending'").get().n);
  const cardinalities = (workflowId = 1) => db.prepare(`SELECT COUNT(r.id) AS records, COUNT(DISTINCT p.codex_task_id) AS tasks
    FROM records r JOIN prompts p ON p.id=r.prompt_id WHERE r.workflow_id=?`).get(workflowId);
  return { root, store, db, seed, record, save, pending, cardinalities, engines,
    now: () => now, setNow: value => { now = value; } };
}

test("pace thresholds require both independent records and distinct tasks", async t => {
  for (const [pace, [minRecords, minTasks]] of Object.entries(requirements)) {
    assert.equal(RECOMMENDATION_PACES[pace].min_occurrences, minRecords, "COUNT_THRESHOLDS: record configuration");
    assert.equal(RECOMMENDATION_PACES[pace].min_chats, minTasks, "COUNT_THRESHOLDS: task configuration");
    for (let records = 0; records <= 10; records++) for (let tasks = 0; tasks <= records; tasks++) {
      assert.equal(meetsThreshold({ episode_count: records, task_count: tasks }, pace),
        records >= minRecords && tasks >= minTasks, `COUNT_THRESHOLDS: ${pace} ${records}/${tasks}`);
    }
    const data = await fixture(t, pace);
    for (let i = 0; i < minRecords; i++) {
      await data.save(data.record(`same-task-${i}`));
      assert.equal(data.pending(), 0, `COUNT_TASKS: ${pace} same-task occurrences cannot dispatch`);
    }
    for (let i = 1; i < minTasks; i++) {
      await data.save(data.record(`new-task-${i}`, `task-${i + 1}`));
      assert.equal(data.pending(), i === minTasks - 1 ? 1 : 0, `COUNT_TASKS: ${pace} distinct task boundary`);
    }
    const fewer = await fixture(t, pace);
    for (let i = 0; i < minRecords - 1; i++) await fewer.save(fewer.record(`below-${i}`, `task-${i % minTasks}`));
    assert.equal(fewer.pending(), 0, `COUNT_RECORDS: ${pace} requires its record boundary`);
    await fewer.save(fewer.record("at-boundary", "task-0"));
    assert.equal(fewer.pending(), 1, `COUNT_RECORDS: ${pace} dispatches at both boundaries`);
  }
});

test("only a record joining its group in its own turn queues a recommendation; a regroup alone never does", async t => {
  const data = await fixture(t);
  for (let i = 0; i < 3; i++) await data.store.addRecord(data.record(`regrouped-${i}`, `task-${i % 2}`), async () => ({ detectionEnabled: true, recommendationEnabled: true }));
  data.db.exec("UPDATE records SET workflow_id=1");
  assert.equal(Number(data.cardinalities().records), 3, "COUNT_REGROUP: records reach the threshold through a regroup");
  assert.equal(data.pending(), 0, "COUNT_REGROUP: a regroup does not queue a recommendation");
  assert.equal(await data.store.claimDispatch({ codexTaskId: "task-0", turnId: "regrouped-2", cwd: "E:/fixture/workspace", claimedAt: NOW, recommendation: "web" }), undefined,
    "COUNT_REGROUP: nothing to claim without a turn that joined the group");
  await data.save(data.record("next-occurrence", "task-0"));
  assert.equal(data.pending(), 1, "COUNT_REGROUP: the next occurrence that joins the group queues once");
});

test("repeated submissions dedupe by turn and by normalized workspace within a task", async t => {
  const data = await fixture(t);
  const first = data.record("original", "task-a", { prompt: "Please carry out operation alpha with all supplied inputs." });
  const results = await Promise.all([data.save(first), data.save(first)]);
  assert.equal(results.filter(result => result?.created).length, 1, "COUNT_DEDUPE: simultaneous same-turn retry writes once");
  await data.save({ ...first, turn_id: "retry", workspace_path: "e:\\FIXTURE\\workspace" });
  assert.equal(Number(data.cardinalities().records), 1, "COUNT_DEDUPE: same text and normalized workspace do not add records");
  await data.save({ ...first, turn_id: "other-workspace", workspace_path: "E:/fixture/other" });
  assert.equal(Number(data.cardinalities().records), 2, "COUNT_DEDUPE: a different workspace is a separate request");
  await data.save({ ...first, turn_id: "other-task", codex_task_id: "task-b" });
  assert.equal(Number(data.cardinalities().records), 3, "COUNT_DEDUPE: another task contributes independently");
  assert.equal(Number(data.cardinalities().tasks), 2, "COUNT_DEDUPE: distinct task identity is retained");
  assert.equal(data.pending(), 1, "COUNT_DEDUPE: valid independent evidence still reaches eager threshold");
});

test("rolling counts use an open lower boundary and reject future or expired evidence", async t => {
  const boundaries = [
    { prompt: -WINDOW + 1, expiry: 1, eligible: true },
    { prompt: -WINDOW, expiry: 1, eligible: false },
    { prompt: -WINDOW - 1, expiry: 1, eligible: false },
    { prompt: 1, expiry: 1, eligible: false },
    { prompt: 0, expiry: 0, eligible: false },
    { prompt: 0, expiry: 1, eligible: true }
  ];
  for (const [index, boundary] of boundaries.entries()) {
    const data = await fixture(t);
    for (let i = 0; i < 3; i++) await data.save(data.record(`window-${i}`, i === 0 ? "task-a" : "task-b"));
    assert.equal(data.pending(), 1, "COUNT_WINDOW: current evidence queues before aging");
    data.db.prepare("UPDATE prompts SET occurred_at=?,expires_at=? WHERE id=1").run(NOW + boundary.prompt, NOW + boundary.expiry);
    data.db.prepare(`INSERT INTO prompts
      (codex_task_id,turn_id,message_id,source,occurred_at,expires_at,workspace_path,body)
      VALUES('cleanup-sentinel','expired','','realtime',?,?,'E:/fixture/workspace','Expired fixture')`).run(NOW - WINDOW - 1, NOW - 1);
    data.db.exec(`CREATE TRIGGER retain_expired_fixture BEFORE DELETE ON prompts
      BEGIN SELECT RAISE(ABORT,'fixture-retains-expired-evidence'); END;`);
    const claim = await data.store.claimDispatch({ codexTaskId: "task-b", turnId: "window-2",
      cwd: "E:/fixture/workspace", claimedAt: NOW, recommendation: "web" });
    assert.equal(!!claim, boundary.eligible, `COUNT_WINDOW: boundary ${index} ${JSON.stringify(boundary)}`);
    if (claim) assert.equal(claim.confirmation_episode_count, 3, "COUNT_WINDOW: accepted count includes only current evidence");
  }
});

test("records from different projects count toward one group", async t => {
  const data = await fixture(t);
  for (let i = 0; i < 3; i++) await data.save(data.record(`project-${i}`, `task-${i % 2}`, { workspace_path: `E:/project-${i}` }));
  assert.equal(data.pending(), 1, "COUNT_PROJECTS: evidence aggregates across projects");
  assert.ok(await data.store.claimDispatch({ codexTaskId: "task-0", turnId: "project-2", cwd: "E:/somewhere-else", claimedAt: NOW, recommendation: "web" }),
    "COUNT_PROJECTS: the turn that reached the threshold claims it in its own workspace");
});

async function engineFixture(t, settings = {}) {
  const data = await fixture(t);
  const config = await openConfigStore(data.root, data.now);
  await config.updateConfig(current => ({ ...current, recommendation_pace: "eager", ...settings }));
  const engine = await createScoutEngine({ pluginRoot: runtime, dataDir: data.root, now: data.now,
    spawnProcess: () => assert.fail("COUNT_OFFLINE: counting checks run no background model call"),
    fetch: async () => assert.fail("COUNT_OFFLINE: default checks cannot call an online model") });
  data.engines.push(engine);
  // No regroup is due inside one fixture day; mark today's attempt so none starts.
  const day = new Date(NOW); const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  data.db.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES ('regroup_attempt_day',?)").run(key);
  const stage = (task, turn, prompt = `Implement requested work ${turn} with verification.`) => engine.stagePrompt({
    session_id: task, turn_id: turn, prompt, cwd: "E:/fixture/workspace", model: "host-model"
  });
  // Records the turn; answers the in-turn check with group 1, as the main model does for the same work.
  const recordTurn = async (task, turn) => {
    let result = await engine.recordTurn({ session_id: task, turn_id: turn, kind: "record", summary });
    if (result.status === "check_required") result = await engine.recordTurn({ session_id: task, turn_id: turn, belongs_to: 1 });
    return result;
  };
  // Stands in for the daily regroup placing earlier records in group 1.
  const regroup = () => data.db.exec("UPDATE records SET workflow_id=1 WHERE workflow_id IS NULL");
  return { ...data, config, engine, stage, recordTurn, regroup };
}

test("workflow feedback requires bound references and preserves stronger restrictions and evidence", async t => {
  const data = await engineFixture(t);
  const second = data.seed();
  for (const [workflowId, prefix] of [[1, "bound"], [second, "other"]]) {
    for (let i = 0; i < 3; i++) await data.save(data.record(`${prefix}-${i}`, `${prefix}-task-${i % 2}`), undefined, workflowId);
  }
  // A task with records in both groups makes an unbound feedback reference ambiguous.
  await data.save(data.record("ambiguous-1", "ambiguous-task"), undefined, 1);
  await data.save(data.record("ambiguous-2", "ambiguous-task"), undefined, second);
  const tables = ["workflows", "dispatches", "prompts", "records"];
  const snapshot = () => tables.map(table => data.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
  const workflow = () => data.db.prepare("SELECT * FROM workflows WHERE id=1").get();
  const secondDispatch = data.db.prepare("SELECT id FROM dispatches WHERE workflow_id=?").get(second).id;
  const original = snapshot();
  const commands = ["cooldown_workflow", "suppress_workflow", "invalidate_workflow", "cover_workflow", "reopen_covered_workflow"];
  const invalidReferences = [
    { session_id: "missing-task" },
    { session_id: "bound-task-0", workflow_id: second + 1000 },
    { session_id: "other-task-0", workflow_id: 1 },
    { session_id: "ambiguous-task" },
    { session_id: "bound-task-0", dispatch_id: secondDispatch },
    { session_id: "bound-task-0", dispatch_id: secondDispatch + 1000 }
  ];
  for (const command of commands) for (const reference of invalidReferences) {
    assert.equal((await data.engine.control({ command, ...reference })).status, "needs_context", "COUNT_FEEDBACK: unbound reference rejects");
    assert.deepEqual(snapshot(), original, "COUNT_FEEDBACK: rejected feedback leaves workflows, dispatches and evidence unchanged");
  }
  const reference = { session_id: "bound-task-0", workflow_id: 1 };
  assert.equal((await data.engine.control({ command: "cooldown_workflow", ...reference })).status, "ok", "COUNT_FEEDBACK: bound cooldown succeeds");
  const cooldown = NOW + WINDOW;
  assert.equal(workflow().cooldown_until, cooldown, "COUNT_FEEDBACK: cooldown lasts thirty days");
  assert.equal((await data.engine.control({ command: "cover_workflow", ...reference })).status, "ok", "COUNT_FEEDBACK: bound cover succeeds");
  assert.equal(workflow().suppression, "permanent", "COUNT_FEEDBACK: coverage suspends recommendations");
  assert.equal(workflow().suppression_reason, "covered", "COUNT_FEEDBACK: coverage records its reason");
  assert.equal((await data.engine.control({ command: "reopen_covered_workflow", ...reference })).status, "ok", "COUNT_FEEDBACK: bound reopen succeeds");
  assert.equal(workflow().suppression, "none", "COUNT_FEEDBACK: reopen removes coverage suspension");
  assert.equal(workflow().suppression_reason, null, "COUNT_FEEDBACK: reopen clears coverage reason");
  assert.equal(workflow().cooldown_until, cooldown, "COUNT_FEEDBACK: reopening coverage retains active cooldown");
  await data.save(data.record("after-reopen", "bound-task-0"));
  assert.equal(data.db.prepare("SELECT COUNT(*) AS n FROM dispatches WHERE workflow_id=1 AND state='pending'").get().n, 0,
    "COUNT_FEEDBACK: retained cooldown blocks new dispatch for reopened workflow");
  assert.equal((await data.engine.control({ command: "suppress_workflow", ...reference })).status, "ok", "COUNT_FEEDBACK: bound refusal succeeds");
  const refused = workflow();
  assert.equal(refused.suppression, "permanent", "COUNT_FEEDBACK: explicit refusal suspends recommendations");
  assert.equal(refused.suppression_reason, "user", "COUNT_FEEDBACK: explicit refusal records its stronger reason");
  for (const command of ["cover_workflow", "reopen_covered_workflow"]) {
    assert.equal((await data.engine.control({ command, ...reference })).status, "ok", "COUNT_FEEDBACK: covered commands acknowledge existing refusal");
    assert.deepEqual(workflow(), refused, "COUNT_FEEDBACK: cover and reopen retain explicit user refusal");
  }
  const claim = await data.store.claimDispatch({ codexTaskId: "other-task-0", turnId: "other-2",
    cwd: "E:/fixture/workspace", claimedAt: NOW, recommendation: "web" });
  assert.equal(claim?.workflow_id, second, "COUNT_FEEDBACK: second workflow has an open dispatch");
  assert.equal(data.db.prepare("SELECT state FROM dispatches WHERE id=?").get(claim.id).state, "dispatching", "COUNT_FEEDBACK: dispatch is claimed before invalidation");
  const evidence = snapshot().slice(2);
  assert.equal((await data.engine.control({ command: "invalidate_workflow", session_id: "other-task-0", dispatch_id: claim.id })).status, "ok",
    "COUNT_FEEDBACK: bound dispatch reference invalidates its workflow");
  assert.equal(data.db.prepare("SELECT state FROM workflows WHERE id=?").get(second).state, "invalidated", "COUNT_FEEDBACK: invalidation persists");
  assert.equal(data.db.prepare("SELECT state FROM dispatches WHERE id=?").get(claim.id).state, "cancelled", "COUNT_FEEDBACK: invalidation cancels an open dispatch");
  assert.deepEqual(snapshot().slice(2), evidence, "COUNT_FEEDBACK: invalidation retains observed evidence");
});

test("follow-ups, skips and a corrected record cannot inflate counts", async t => {
  const data = await engineFixture(t);
  await data.stage("task-a", "first");
  const rejected = await data.engine.recordTurn({ session_id: "task-a", turn_id: "first", kind: "record", summary: { ...summary, output: undefined } });
  assert.equal(rejected.status, "invalid", "COUNT_RECORD: malformed record is rejected");
  assert.equal(rejected.retry_allowed, true, "COUNT_RECORD: a correction is allowed");
  assert.equal((await data.recordTurn("task-a", "first")).status, "accepted", "COUNT_RECORD: corrected record is accepted");
  assert.equal((await data.recordTurn("task-a", "first")).status, "ignored", "COUNT_RECORD: repeated accepted record is ignored");
  for (let i = 0; i < 5; i++) {
    const turn = `follow-up-${i}`;
    await data.stage("task-a", turn, `Continue work and adjust presentation ${i}.`);
    assert.equal((await data.engine.recordTurn({ session_id: "task-a", turn_id: turn, kind: i % 2 ? "skip" : "follow_up" })).status, "accepted",
      "COUNT_RECORD: follow-ups and skips persist no work");
  }
  assert.equal(Number(data.db.prepare("SELECT COUNT(*) AS n FROM records").get().n), 1, "COUNT_RECORD: corrected retry and follow-ups keep one record");
  assert.equal(Number(data.db.prepare("SELECT COUNT(*) AS n FROM prompts").get().n), 1, "COUNT_RECORD: skip payloads do not persist prompts");
});

test("both switches gate counting and dispatch independently", async t => {
  for (const detection_enabled of [false, true]) for (const recommendation_enabled of [false, true]) {
    const data = await engineFixture(t, { detection_enabled, recommendation_enabled });
    for (let i = 0; i < 3; i++) {
      const task = `switch-task-${i % 2}`, turn = `switch-${i}`;
      const staged = await data.stage(task, turn);
      assert.equal(!!staged.hookSpecificOutput, detection_enabled, "COUNT_SWITCHES: detection gates recording instructions");
      const result = await data.recordTurn(task, turn);
      assert.equal(result.status, detection_enabled ? "accepted" : "ignored", "COUNT_SWITCHES: detection gates record writes");
      data.regroup();
    }
    assert.equal(Number(data.cardinalities().records), detection_enabled ? 3 : 0, "COUNT_SWITCHES: recommendation off retains counted evidence");
    assert.equal(data.pending(), detection_enabled && recommendation_enabled ? 1 : 0, "COUNT_SWITCHES: both switches required to queue");
    const fresh = (await openConfigStore(data.root, data.now)).readConfig();
    assert.equal(fresh.detection_enabled, detection_enabled, "COUNT_SWITCHES: detection preference survives fresh store");
    assert.equal(fresh.recommendation_enabled, recommendation_enabled, "COUNT_SWITCHES: recommendation preference survives fresh store");
  }
  const late = await engineFixture(t);
  for (let i = 0; i < 2; i++) { await late.stage(`late-task-${i}`, `late-${i}`); await late.recordTurn(`late-task-${i}`, `late-${i}`); late.regroup(); }
  await late.stage("late-task-0", "late-check");
  assert.equal((await late.engine.recordTurn({ session_id: "late-task-0", turn_id: "late-check", kind: "record", summary })).status, "check_required");
  await late.engine.control({ command: "disable_recommendations" });
  assert.equal((await late.engine.recordTurn({ session_id: "late-task-0", turn_id: "late-check", belongs_to: 1 })).status, "accepted",
    "COUNT_SWITCHES: the check answer is still recorded");
  assert.equal(late.pending(), 0, "COUNT_SWITCHES: recommendations turned off before the check answer queue nothing");
  assert.equal(Number(late.cardinalities().records), 3, "COUNT_SWITCHES: the answered record still counts");
});

test("each configured pace sets the in-turn check and real dispatch eligibility", async t => {
  for (const [pace, [minRecords, minTasks]] of Object.entries(requirements)) {
    const data = await engineFixture(t, { recommendation_pace: pace });
    for (let i = 0; i < minRecords; i++) {
      const task = `pace-task-${i % minTasks}`, turn = `pace-${i}`;
      await data.stage(task, turn);
      const first = await data.engine.recordTurn({ session_id: task, turn_id: turn, kind: "record", summary });
      assert.equal(first.status === "check_required", i === minRecords - 1, `COUNT_PACE_RUNTIME: ${pace} checks only one record short`);
      if (first.status === "check_required") assert.equal((await data.engine.recordTurn({ session_id: task, turn_id: turn, belongs_to: 1 })).status, "accepted");
      assert.equal(data.pending(), i === minRecords - 1 ? 1 : 0, `COUNT_PACE_RUNTIME: ${pace} queues at its configured threshold`);
      data.regroup();
    }
  }
});

test("switch commands preserve counts and require new eligible work after reopening", async t => {
  const data = await engineFixture(t, { recommendation_enabled: false });
  for (let i = 0; i < 3; i++) {
    await data.stage(`task-${i % 2}`, `disabled-${i}`);
    assert.equal((await data.recordTurn(`task-${i % 2}`, `disabled-${i}`)).status, "accepted", "COUNT_REOPEN: disabled recommendations still count");
    data.regroup();
  }
  assert.equal(data.pending(), 0, "COUNT_REOPEN: recommendation off does not queue");
  assert.equal((await data.engine.control({ command: "enable_recommendations" })).status, "ok", "COUNT_REOPEN: recommendation command succeeds");
  assert.equal(data.pending(), 0, "COUNT_REOPEN: enabling does not dispatch past evidence immediately");
  await data.stage("task-a", "after-reopen");
  await data.recordTurn("task-a", "after-reopen");
  assert.equal(data.pending(), 1, "COUNT_REOPEN: new independent work can queue retained evidence");
  const closedRecommendation = await data.engine.control({ command: "disable_recommendations" });
  assert.equal(closedRecommendation.status, "ok", "COUNT_REOPEN: recommendation disable succeeds");
  assert.equal(closedRecommendation.summary.detection_enabled, true, "COUNT_REOPEN: recommendation toggle retains detection");
  assert.equal(data.pending(), 0, "COUNT_REOPEN: disabling cancels pending dispatch");
  await data.engine.control({ command: "enable_recommendations" });
  await data.stage("task-a", "before-detection-close");
  const closedDetection = await data.engine.control({ command: "disable_detection" });
  assert.equal(closedDetection.status, "ok", "COUNT_REOPEN: detection disable succeeds");
  assert.equal(closedDetection.summary.recommendation_enabled, true, "COUNT_REOPEN: detection toggle retains recommendation preference");
  assert.equal((await data.recordTurn("task-a", "before-detection-close")).status, "ignored", "COUNT_REOPEN: disable discards staged work");
  assert.equal(Number(data.cardinalities().records), 4, "COUNT_REOPEN: disabled staged work adds no record");
  const persisted = (await openConfigStore(data.root, data.now)).readConfig();
  assert.equal(persisted.detection_enabled, false, "COUNT_REOPEN: detection command persists");
  assert.equal(persisted.recommendation_enabled, true, "COUNT_REOPEN: recommendation command persists");
  assert.equal((await data.engine.control({ command: "enable_detection" })).status, "ok", "COUNT_REOPEN: detection reopens");
  assert.equal(data.pending(), 0, "COUNT_REOPEN: enabling detection does not revive cancelled dispatch");
  await data.stage("task-a", "fresh-detection-work");
  await data.recordTurn("task-a", "fresh-detection-work");
  assert.equal(data.pending(), 1, "COUNT_REOPEN: new eligible work queues after detection reopening");
});

const HOUR = 60 * 60 * 1000;
const localMidnight = (at, days) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime(); };
// Moving the clock into a new day would start the daily regroup; mark that day as attempted too.
const advanceTo = (data, at) => {
  data.setNow(at);
  const day = new Date(at); const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  data.db.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES ('regroup_attempt_day',?)").run(key);
};

test("pause lengths map to an end time, and a pause without a length lasts until tomorrow", () => {
  assert.equal(pauseEndsAt({ hours: 12 }, NOW), NOW + 12 * HOUR, "COUNT_PAUSE: 半天 is twelve hours");
  assert.equal(pauseEndsAt({ hours: 1 }, NOW), NOW + HOUR, "COUNT_PAUSE: an hour");
  assert.equal(pauseEndsAt({}, NOW), localMidnight(NOW, 1), "COUNT_PAUSE: no length pauses until local midnight tomorrow");
  assert.equal(pauseEndsAt({ until: "tomorrow" }, NOW), localMidnight(NOW, 1), "COUNT_PAUSE: until tomorrow");
  for (let offset = 0; offset < 7; offset++) {
    const at = NOW + offset * 24 * HOUR, end = new Date(pauseEndsAt({ until: "next_week" }, at));
    assert.equal(end.getDay(), 1, "COUNT_PAUSE: this week ends at next Monday");
    assert.equal(end.getTime(), localMidnight(end.getTime(), 0), "COUNT_PAUSE: next Monday at midnight");
    assert.ok(end.getTime() > at && end.getTime() <= localMidnight(at, 7), "COUNT_PAUSE: within the coming week");
  }
  const later = new Date(NOW); later.setHours(18, 30, 0, 0);
  assert.equal(describeTime(later.getTime(), later.getTime() - HOUR), "今天 18:30", "COUNT_PAUSE: same day reads 今天");
  assert.equal(describeTime(localMidnight(NOW, 1), NOW), "明天 00:00", "COUNT_PAUSE: next day reads 明天");
  const far = new Date(localMidnight(NOW, 5));
  assert.equal(describeTime(far.getTime(), NOW), `${far.getMonth() + 1}月${far.getDate()}日 00:00`, "COUNT_PAUSE: later days show the date");
});

test("pause phrases are controls, not recorded work, and pause commands reject two lengths", async t => {
  const data = await engineFixture(t);
  for (const [i, prompt] of ["推荐提醒先关半天", "先暂停一下推荐提示", "SkillPing 推荐暂停到明天", "这周别提醒", "pause recommendations for an hour"].entries()) {
    assert.equal((await data.stage("phrase-task", `phrase-${i}`, prompt)).hookSpecificOutput, undefined, `COUNT_PAUSE: "${prompt}" is a control request`);
  }
  assert.ok((await data.stage("phrase-task", "phrase-work")).hookSpecificOutput, "COUNT_PAUSE: ordinary work is still staged");
  assert.equal((await data.engine.control({ command: "pause_recommendations", hours: 2, until: "tomorrow" })).status, "needs_context",
    "COUNT_PAUSE: hours and until together are rejected");
});

test("a recommendation pause keeps counting, ends by itself, ends when turned on, and an explicit off stays off", async t => {
  const data = await engineFixture(t);
  const paused = await data.engine.control({ command: "pause_recommendations", hours: 12 });
  const ends = describeTime(NOW + 12 * HOUR, NOW);
  assert.equal(paused.status, "ok", "COUNT_PAUSE: pause succeeds");
  assert.equal(paused.message, `暂停推荐到${ends}，到时自动恢复；期间照常记录，不会丢失。`, "COUNT_PAUSE: reply names the resume time");
  assert.equal(paused.summary.recommendation_enabled, true, "COUNT_PAUSE: a pause keeps the switch on");
  assert.equal(paused.summary.recommendation_paused_until, ends, "COUNT_PAUSE: summary shows the resume time");
  const status = await data.engine.control({ command: "status" });
  assert.equal(status.message, `SkillPing 状态已读取。推荐暂停到${ends}，到时自动恢复。`, "COUNT_PAUSE: status says when the pause ends");
  for (let i = 0; i < 3; i++) {
    await data.stage(`pause-task-${i % 2}`, `pause-${i}`);
    assert.equal((await data.recordTurn(`pause-task-${i % 2}`, `pause-${i}`)).status, "accepted", "COUNT_PAUSE: paused recommendations still record");
    data.regroup();
  }
  assert.equal(Number(data.cardinalities().records), 3, "COUNT_PAUSE: records kept while paused");
  assert.equal(data.pending(), 0, "COUNT_PAUSE: paused recommendations queue nothing");
  assert.equal((await openConfigStore(data.root, data.now)).readConfig().recommendation_paused_until, NOW + 12 * HOUR, "COUNT_PAUSE: pause persists");

  advanceTo(data, NOW + 12 * HOUR);
  const resumed = await data.engine.control({ command: "status" });
  assert.equal(resumed.summary.recommendation_paused_until, null, "COUNT_PAUSE: pause ends by itself at its time");
  assert.equal(resumed.message, "SkillPing 状态已读取。", "COUNT_PAUSE: status no longer mentions a pause");
  await data.stage("pause-task-0", "after-pause");
  await data.recordTurn("pause-task-0", "after-pause");
  assert.equal(data.pending(), 1, "COUNT_PAUSE: recommendations resume after the pause with the kept records");

  const unspecified = await data.engine.control({ command: "pause_recommendations" });
  assert.equal(unspecified.message, `没说暂停多久，先暂停推荐到${describeTime(localMidnight(data.now(), 1), data.now())}，到时自动恢复；期间照常记录，不会丢失。`,
    "COUNT_PAUSE: no length pauses until tomorrow and says so");
  assert.equal(data.pending(), 0, "COUNT_PAUSE: pausing cancels a waiting recommendation");
  const on = await data.engine.control({ command: "enable_recommendations" });
  assert.equal(on.summary.recommendation_paused_until, null, "COUNT_PAUSE: turning recommendations on ends the pause");
  assert.equal((await openConfigStore(data.root, data.now)).readConfig().recommendation_paused_until, null, "COUNT_PAUSE: ended pause is stored");

  await data.engine.control({ command: "disable_recommendations" });
  advanceTo(data, data.now() + 10 * 24 * HOUR);
  const off = await data.engine.control({ command: "status" });
  assert.equal(off.summary.recommendation_enabled, false, "COUNT_PAUSE: explicit off stays off");
  assert.equal(off.summary.recommendation_paused_until, null, "COUNT_PAUSE: explicit off is not a pause");
  assert.match((await data.engine.control({ command: "pause_recommendations", hours: 2 })).message, /^推荐已是关闭状态/u,
    "COUNT_PAUSE: pausing a switched-off feature leaves it off");
});

test("a detection pause stops recording until it ends", async t => {
  const data = await engineFixture(t);
  await data.stage("detect-task", "before-pause");
  const paused = await data.engine.control({ command: "pause_detection", hours: 1 });
  assert.equal(paused.message, `暂停检测到${describeTime(NOW + HOUR, NOW)}，期间不记录新工作，也不推荐；到时自动恢复。`, "COUNT_PAUSE: detection pause reply");
  assert.equal(paused.summary.detection_enabled, true, "COUNT_PAUSE: detection switch stays on");
  assert.equal((await data.recordTurn("detect-task", "before-pause")).status, "ignored", "COUNT_PAUSE: detection pause discards staged work");
  assert.equal((await data.stage("detect-task", "during-pause")).hookSpecificOutput, undefined, "COUNT_PAUSE: paused detection stages nothing");
  advanceTo(data, NOW + HOUR);
  assert.ok((await data.stage("detect-task", "after-pause")).hookSpecificOutput, "COUNT_PAUSE: detection resumes by itself");
  assert.equal((await data.recordTurn("detect-task", "after-pause")).status, "accepted", "COUNT_PAUSE: records again after the pause");
});

test("pace commands persist all three behaviors for a fresh engine", async t => {
  const data = await engineFixture(t);
  for (const pace of Object.keys(requirements)) {
    const result = await data.engine.control({ command: "set_recommendation_pace", pace });
    assert.equal(result.status, "ok", "COUNT_PACE_CONTROL: current command succeeds");
    assert.equal(result.summary.recommendation_pace, pace, "COUNT_PACE_CONTROL: returned summary matches pace");
    const freshConfig = await openConfigStore(data.root, data.now);
    assert.equal(freshConfig.readConfig().recommendation_pace, pace, "COUNT_PACE_CONTROL: fresh store reads persisted pace");
    assert.equal(JSON.parse(await readFile(path.join(data.root, "config.json"), "utf8")).recommendation_pace, pace,
      "COUNT_PACE_CONTROL: disk stores requested pace");
  }
  await releaseIdleStorage(data.engine);
  const freshEngine = await createScoutEngine({ pluginRoot: runtime, dataDir: data.root, now: data.now, spawnProcess: spawn });
  data.engines.push(freshEngine);
  const status = await freshEngine.control({ command: "status" });
  assert.equal(status.summary.recommendation_pace, "cautious", "COUNT_PACE_CONTROL: fresh engine uses persisted setting");
});
