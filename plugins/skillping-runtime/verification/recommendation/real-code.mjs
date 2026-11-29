import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

const runtime = path.resolve(import.meta.dirname, "../..");
const NOW = 1_792_454_400_000;
const WINDOW = 30 * 86_400_000;
const TIMEOUT = 600_000;
const CWD = "E:/fixture/workspace";
const prototype = { name: "Implement approved changes", definition: "Implement an approved change and verify the integrated result" };
const summary = { goal: "Implement an approved change and verify the integrated result", method: "Inspect dependencies, implement the change, verify behavior",
  output: "Verified implementation", conditions: "Approved specification and runnable repository" };
const controls = async () => ({ detectionEnabled: true, recommendationEnabled: true });
const plain = value => JSON.parse(JSON.stringify(value));

function check(rule, condition, message) {
  if (condition) return;
  const error = new Error(`${rule}: ${message}`);
  error.rule = rule;
  throw error;
}

async function fixture(buildRoot, events, count = 1) {
  const root = await mkdtemp(path.join(tmpdir(), "skillping-recommendation-"));
  const load = file => import(pathToFileURL(path.join(buildRoot, "dist", file)));
  const [{ openStorage, localDay }, { openConfigStore }, { createScoutEngine, releaseIdleStorage }, { createHandlers }] = await Promise.all([
    load("storage.js"), load("config.js"), load("engine.js"), load("mcp/server.js")
  ]);
  let now = NOW;
  let sequence = 0;
  const config = await openConfigStore(root, () => now);
  await config.updateConfig(current => ({ ...current, intro_seen: true, recommendation_pace: "eager" }));
  const filename = path.join(root, "scout.sqlite");
  const store = await openStorage({ filename, now: () => now, recommendationPace: () => "eager" });
  const db = new DatabaseSync(filename);
  for (let i = 0; i < count; i++) db.prepare(`INSERT INTO workflows (state,prototype_json,last_seen_at,suppression,created_at,updated_at)
    VALUES('active',?,?,'none',?,?)`).run(JSON.stringify(prototype), now, now, now);
  // No daily regroup runs inside a fixture day.
  db.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES ('regroup_attempt_day',?)").run(localDay(now));
  const record = (task, turn) => ({
    codex_task_id: task, turn_id: turn, source: "realtime", occurred_at: now,
    expires_at: now + WINDOW, workspace_path: CWD, prompt: `Implement independent work ${task} ${turn}`, summary
  });
  // A record joins group 1 in its own turn, as the in-turn check does.
  const add = async (task = `task-${sequence}`, turn = `turn-${sequence++}`) => {
    const result = await store.addRecord(record(task, turn), controls);
    assert.ok(result?.created, "FIXTURE: record stored");
    await store.assignToGroup({ recordId: result.record_id, workflowId: 1, codexTaskId: task, turnId: turn }, controls);
    // Retained data can still expose two pending workflows to one turn's claim race.
    if (count>1) {
      const prompt = Number(db.prepare(`INSERT INTO prompts (codex_task_id,turn_id,message_id,source,occurred_at,expires_at,workspace_path,body)
        VALUES (?,?,'retained','realtime',?,?,?,'retained fixture')`).run(task, turn, now, now + WINDOW, CWD).lastInsertRowid);
      db.prepare("INSERT INTO records (prompt_id,summary_json,workflow_id,created_at) VALUES (?,?,2,?)").run(prompt, JSON.stringify(summary), now);
      db.exec(`INSERT INTO dispatches(workflow_id,triggered_codex_task_id,trigger_source,state,prompt_template_version,created_at)
        SELECT 2,triggered_codex_task_id,trigger_source,'pending',prompt_template_version,created_at FROM dispatches
        WHERE workflow_id=1 AND state='pending' AND NOT EXISTS(SELECT 1 FROM dispatches WHERE workflow_id=2 AND state='pending')`);
    }
    return { task, turn };
  };
  for (let i = 0; i < 4; i++) await add();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dispatches WHERE state='pending'").get().n,count,"FIXTURE: race retains every eligible workflow");
  const fetch = async () => assert.fail("FIXTURE: recommendation checks call no online model");
  const engine = await createScoutEngine({ pluginRoot: runtime, dataDir: root, now: () => now, spawnProcess: spawn, fetch });
  const handlers = createHandlers(engine);
  const extraStores = [];
  const snapshot = () => plain({
    dispatches: db.prepare("SELECT id,workflow_id,state,claimed_at,finished_at,error_code FROM dispatches ORDER BY id").all(),
    requests: db.prepare("SELECT id,dispatch_id,completed_at,recommendation_count FROM recommendation_requests ORDER BY dispatch_id").all(),
    workflows: db.prepare("SELECT id,cooldown_until,recommendation_silenced_by FROM workflows ORDER BY id").all()
  });
  const log = action => events.push({ action, now, ...snapshot() });
  const claim = async (task = "task-3", turn = "turn-3", connection = store) => {
    const result = await connection.claimDispatch({ codexTaskId: task, turnId: turn, cwd: CWD, claimedAt: now, recommendation: "web" });
    log(`claim ${task}/${turn}`);
    return result;
  };
  const packet = async (task = "current-task", turn = "current-turn") => {
    await handlers.stage_prompt({ session_id: task, turn_id: turn, prompt: `Implement independent work ${turn}`, cwd: CWD, model: "fixture-host" });
    const check = await handlers.record_turn({ session_id: task, turn_id: turn, kind: "record", summary });
    assert.equal(check.status, "check_required", "production record asks the in-turn check");
    const result = await handlers.record_turn({ session_id: task, turn_id: turn, belongs_to: 1 });
    assert.equal(result.status, "accepted", "production check answer accepted");
    assert.equal(typeof result.recommendation_instructions, "string", "production accepted result carries web packet");
    const value = JSON.parse(result.recommendation_instructions);
    assert.equal(value.finish_call.tool, "finish_recommendation");
    assert.match(value.finish_call.arguments.recommendation_id, /^[a-f0-9-]{36}$/u);
    log(`record_turn packet ${task}/${turn}`);
    return { id: value.finish_call.arguments.recommendation_id, task, turn };
  };
  const finish = async (id, receipt) => {
    const result = await handlers.finish_recommendation({ recommendation_id: id, ...receipt });
    log(`finish_recommendation ${receipt.status} -> ${result.status}`);
    return result;
  };
  return { root, config, store, db, handlers, add, claim, packet, finish, snapshot, log,
    now: () => now, advance: ms => { now += ms; },
    otherStore: async () => {
      const other = await openStorage({ filename, now: () => now, recommendationPace: () => "eager" });
      extraStores.push(other);
      return other;
    },
    close: async () => {
      await releaseIdleStorage(engine);
      for (const other of extraStores) other.close();
      store.close();
      db.close();
      assert.equal(path.dirname(root), path.resolve(tmpdir()), "FIXTURE: temporary data parent");
      assert.ok(path.basename(root).startsWith("skillping-recommendation-"), "FIXTURE: temporary data prefix");
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function withFixture(buildRoot, events, work, count) {
  const data = await fixture(buildRoot, events, count);
  try { await work(data); } finally { await data.close(); }
}

const scenarios = {
  async "turn-receipt"(buildRoot, events) {
    await withFixture(buildRoot, events, async data => {
      const children = Array.from({ length: 2 }, () => fork(path.join(import.meta.dirname, "claim-worker.mjs"),
        [buildRoot, path.join(data.root, "scout.sqlite"), String(data.now())],
        { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] }));
      const exits = children.map(child => once(child, "close"));
      let claims;
      try {
        const ready = await Promise.all(children.map(child => once(child, "message", { signal: AbortSignal.timeout(15_000) })));
        assert.ok(ready.every(([message]) => message.kind === "ready"), "FIXTURE: both processes opened SQLite before claiming");
        const responses = children.map(child => once(child, "message", { signal: AbortSignal.timeout(15_000) }));
        for (const child of children) child.send("claim");
        const messages = await Promise.all(responses);
        assert.ok(messages.every(([message]) => message.kind === "claim"), "FIXTURE: both processes returned a claim result");
        claims = messages.map(([message]) => message.value);
        assert.ok((await Promise.all(exits)).every(([code]) => code === 0), "FIXTURE: claim workers exit normally");
      } finally {
        for (const child of children) if (child.exitCode === null) child.kill();
        await Promise.all(exits);
      }
      data.log("two ready processes raced one task/turn");
      check("ONE_CLAIM_PER_TURN", claims.filter(Boolean).length === 1, "independent processes claimed two workflows for one turn");
      const first = claims.find(Boolean);
      assert.ok(first.recommendation_id);
      assert.equal((await data.finish(first.recommendation_id, { status: "unavailable", unavailable_reason: "lookup_failed" })).status, "accepted");
      const other = await data.otherStore();
      check("ONE_CLAIM_PER_TURN", await data.claim("task-3", "turn-3", other) === undefined, "a failure released the persistent turn receipt");
      assert.equal(data.snapshot().requests.length, 1);
    }, 2);
  },
  async "completion"(buildRoot, events) {
    for (const count of [0, 3]) await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      const receipt = { status: "completed", recommendation_count: count };
      const finishedAt = data.now();
      check("COMPLETION_ATOMICITY", (await data.finish(packet.id, receipt)).status === "accepted", "a valid public completed receipt was rejected");
      const state = data.snapshot();
      check("COMPLETION_ATOMICITY", state.dispatches[0].state === "dispatched" && state.requests[0].completed_at === finishedAt &&
        state.requests[0].recommendation_count === count && state.workflows[0].cooldown_until === finishedAt + WINDOW &&
        state.workflows[0].recommendation_silenced_by === null, "completion receipt, dispatched state and cooldown diverged");
      assert.equal((await data.finish(packet.id, receipt)).status, "ignored", "duplicate completion");
      assert.equal((await data.finish(packet.id, { status: "no_improvement", baseline_skill: "fixture:applied" })).status, "ignored", "late opposing completion");
      assert.equal(await data.store.retryUnverifiedDispatch(state.dispatches[0].id, data.now()), false, "verified web result cannot enter legacy retry");
      assert.deepEqual(data.snapshot(), state, "duplicate completion has no effects");
      await data.add("next-task", "next-turn");
      assert.equal(await data.claim("next-task", "next-turn"), undefined, "completed(0) also starts cooldown");
    });
  },
  async "baseline-silence"(buildRoot, events) {
    await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      const receipt = { status: "no_improvement", baseline_skill: "fixture:applied-core" };
      check("BASELINE_SILENCE", (await data.finish(packet.id, receipt)).status === "accepted", "valid no_improvement receipt rejected");
      const state = data.snapshot();
      check("BASELINE_SILENCE", state.dispatches[0].state === "dispatched" && state.requests[0].completed_at === data.now() &&
        state.requests[0].recommendation_count === 0 && state.workflows[0].recommendation_silenced_by === receipt.baseline_skill &&
        state.workflows[0].cooldown_until === null, "baseline receipt and permanent capability silence diverged");
      assert.equal((await data.finish(packet.id, receipt)).status, "ignored", "duplicate baseline completion");
      assert.equal(await data.store.retryUnverifiedDispatch(state.dispatches[0].id, data.now()), false);
      assert.equal((await data.finish(packet.id, { status: "completed", recommendation_count: 2 })).status, "ignored");
      data.advance(WINDOW + 1);
      for (let i = 0; i < 4; i++) await data.add(`silenced-task-${i}`, `silenced-turn-${i}`);
      assert.equal(await data.claim("silenced-task-3", "silenced-turn-3"), undefined, "silence outlives cooldown and still allows new observations");
      assert.ok(data.db.prepare("SELECT COUNT(*) AS n FROM records WHERE workflow_id=1").get().n >= 4);
    });
  },
  async "expiry"(buildRoot, events) {
    for (const elapsed of [30_000, TIMEOUT - 1, TIMEOUT, TIMEOUT + 1]) await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      data.advance(elapsed);
      const result = await data.finish(packet.id, { status: "no_improvement", baseline_skill: "fixture:applied-core" });
      check("WEB_EXPIRY", result.status === (elapsed < TIMEOUT ? "accepted" : "ignored"), `web completion at ${elapsed}ms violated the ten-minute boundary`);
      const state = data.snapshot();
      if (elapsed >= TIMEOUT) check("WEB_EXPIRY", state.dispatches[0].state === "failed" && state.dispatches[0].error_code === "dispatch_interrupted" &&
        state.requests[0].completed_at === null && state.workflows[0].recommendation_silenced_by === null && state.workflows[0].cooldown_until === null,
        "expired no_improvement authorized silence or completion");
    });
    await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      data.advance(30_000);
      await (await data.otherStore()).getStatusCounts();
      assert.equal(data.snapshot().dispatches[0].state, "dispatching", "web claim survives legacy thirty-second recovery");
      data.advance(TIMEOUT - 30_000);
      await data.store.getStatusCounts();
      check("WEB_EXPIRY", data.snapshot().dispatches[0].state === "failed", "lazy cleanup did not retire exactly expired web request");
      assert.equal((await data.finish(packet.id, { status: "completed", recommendation_count: 1 })).status, "ignored");
    });
  },
  async "final-eligibility"(buildRoot, events) {
    const changes = {
      evidence: data => data.db.exec(`UPDATE records SET workflow_id=NULL WHERE prompt_id IN
        (SELECT id FROM prompts WHERE codex_task_id='current-task')`),
      prototype: data => data.db.prepare("UPDATE workflows SET prototype_json=?").run(JSON.stringify({ ...prototype, definition: "A materially different piece of work" })),
      threshold: data => data.db.exec("UPDATE records SET workflow_id=NULL WHERE prompt_id IN (SELECT id FROM prompts WHERE codex_task_id!='current-task')"),
      suppression: data => data.db.exec("UPDATE workflows SET suppression='permanent'"),
      state: data => data.db.exec("UPDATE workflows SET state='invalidated'"),
      cooldown: data => data.db.prepare("UPDATE workflows SET cooldown_until=?").run(data.now() + 1),
      silence: data => data.db.exec("UPDATE workflows SET recommendation_silenced_by='fixture:other'"),
      detection: data => data.config.updateConfig(current => ({ ...current, detection_enabled: false })),
      recommendation: data => data.config.updateConfig(current => ({ ...current, recommendation_enabled: false }))
    };
    for (const [name, change] of Object.entries(changes)) await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      await change(data);
      data.log(`invalidate ${name}`);
      const result = await data.finish(packet.id, { status: "completed", recommendation_count: 2 });
      const state = data.snapshot();
      check("FINAL_ELIGIBILITY", result.status === "ignored" && state.dispatches[0].state === "cancelled" && state.requests[0].completed_at === null,
        `completion ignored changed ${name} and committed a stale receipt`);
    });
  },
  async "invalid-and-stop"(buildRoot, events) {
    await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      const before = data.snapshot();
      for (const receipt of [
        { status: "completed", recommendation_count: -1 }, { status: "completed", recommendation_count: 4 },
        { status: "completed", recommendation_count: 1.5 }, { status: "completed", recommendation_count: 1, baseline_skill: "fixture" },
        { status: "no_improvement", baseline_skill: "E:/private/path" }, { status: "no_improvement", baseline_skill: "fixture", recommendation_count: 0 },
        { status: "unavailable", unavailable_reason: "not_tried" }, { status: "unavailable", unavailable_reason: "tools_missing", recommendation_count: 0 }
      ]) assert.equal((await data.finish(packet.id, receipt)).status, "invalid", "strict selected receipt fields");
      assert.equal((await data.finish("malformed", { status: "completed", recommendation_count: 0 })).status, "invalid");
      assert.equal((await data.finish("00000000-0000-4000-8000-000000000000", { status: "completed", recommendation_count: 0 })).status, "ignored");
      assert.deepEqual(data.snapshot(), before, "invalid and unknown receipts have no effect");
      assert.deepEqual(await data.handlers.claim_dispatch({ session_id: packet.task, turn_id: packet.turn, stop_hook_active: false }), {}, "public Stop handler never claims");
      check("STOP_INTERRUPTION", data.snapshot().dispatches[0].state === "failed" && data.snapshot().dispatches[0].error_code === "dispatch_interrupted",
        "Stop did not interrupt the in-flight web request");
      assert.equal((await data.finish(packet.id, { status: "completed", recommendation_count: 1 })).status, "ignored");
    });
  },
  async "failure-retry"(buildRoot, events) {
    for (const reason of ["tools_missing", "guide_unreadable", "lookup_failed", "query_unsafe"]) await withFixture(buildRoot, events, async data => {
      const first = await data.claim();
      for (let attempt = 0; attempt < 3; attempt++) {
        let claim = first;
        if (attempt > 0) {
          data.advance(attempt === 1 ? 1 : 300_000);
          const ids = await data.add(`retry-task-${attempt}`, `retry-turn-${attempt}`);
          claim = await data.claim(ids.task, ids.turn);
        }
        assert.ok(claim, `retry ${attempt} allowed at five-minute equality`);
        const result = await data.finish(claim.recommendation_id, { status: "unavailable", unavailable_reason: reason });
        check("FAILURE_RETRY", result.status === "accepted", "checked lookup failure was not recorded");
        const state = data.snapshot();
        check("FAILURE_RETRY", state.dispatches.at(-1).state === "failed" && state.dispatches.at(-1).error_code === `search_unavailable:${reason}` &&
          state.requests.every(item => item.completed_at === null) && state.workflows[0].cooldown_until === null && state.workflows[0].recommendation_silenced_by === null,
          "lookup failure authorized a success receipt, cooldown or silence");
        check("FAILURE_RETRY", (await data.finish(claim.recommendation_id, { status: "unavailable", unavailable_reason: reason })).status === "ignored" &&
          (await data.finish(claim.recommendation_id, { status: "completed", recommendation_count: 1 })).status === "ignored",
          "failed request accepted a duplicate or late successful receipt");
        assert.deepEqual(data.snapshot(), state, "duplicate failure cannot increment retries or write a receipt");
        if (attempt === 0) {
          data.advance(299_999);
          const ids = await data.add("early-task", "early-turn");
          assert.equal(await data.claim(ids.task, ids.turn), undefined, "retry before five minutes denied");
        }
      }
      data.advance(300_000);
      const capped = await data.add("capped-task", "capped-turn");
      check("FAILURE_RETRY", await data.claim(capped.task, capped.turn) === undefined, "fourth retry inside one-hour window passed cap");
      data.advance(3_600_000 - 900_000);
      const boundary = await data.add("boundary-task", "boundary-turn");
      check("FAILURE_RETRY", !!await data.claim(boundary.task, boundary.turn), "one-hour equality did not expire first failed attempt");
    });
  },
  async "contention"(buildRoot, events) {
    await withFixture(buildRoot, events, async data => {
      const claim = await data.claim();
      let reads = 0;
      data.db.exec("BEGIN IMMEDIATE");
      const result = await data.store.finishRecommendation({ recommendation_id: claim.recommendation_id, status: "completed", recommendation_count: 1,
        finishedAt: data.now(), dispatchEnabled: async () => {
          if (++reads === 2) data.db.exec("ROLLBACK");
          return reads === 1;
        } });
      check("LIVE_RETRY_CONTROLS", reads === 2 && result === false && data.snapshot().requests[0].completed_at === null &&
        data.snapshot().dispatches[0].state === "cancelled", "bounded busy retry did not refresh disabled control before committing");
      data.log("busy retry refreshed controls");
    });
    await withFixture(buildRoot, events, async data => {
      const packet = await data.packet();
      const other = await data.otherStore();
      const value = { recommendation_id: packet.id, status: "completed", recommendation_count: 2, finishedAt: data.now(), dispatchEnabled: async () => true };
      const results = await Promise.all([data.store.finishRecommendation(value), other.finishRecommendation(value)]);
      check("COMPLETION_ATOMICITY", results.filter(Boolean).length === 1, "competing completions committed twice");
      check("COMPLETION_ATOMICITY", data.snapshot().requests.filter(item => item.completed_at !== null).length === 1, "completion receipt duplicated");
      data.log("independent connections competed for completion");
    });
  }
};

export const scenarioNames = Object.keys(scenarios);

export async function runScenario(buildRoot, name) {
  const events = [];
  try {
    assert.ok(Object.hasOwn(scenarios, name), `FIXTURE: known scenario ${name}`);
    await scenarios[name](buildRoot, events);
    return { kind: "pass", scenario: name, events };
  } catch (error) {
    const rule = error.rule ?? (error instanceof assert.AssertionError && !error.message.startsWith("FIXTURE:") ? "WEB_CONTRACT" : null);
    return { kind: rule ? "invariant-failed" : "incomplete", scenario: name,
      rule, message: error.message, stack: error.stack, events };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const result = await runScenario(path.resolve(process.argv[2] ?? runtime), process.argv[3]);
  console.log(JSON.stringify(result));
  process.exitCode = result.kind === "pass" ? 0 : 1;
}
