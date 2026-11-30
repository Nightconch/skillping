import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Assertion messages starting with GROUP_ name the rule verification/grouping mutates.
const runtime = path.resolve(import.meta.dirname, "..");
const dist = process.env.SKILLPING_GROUPING_DIST ?? path.join(runtime, "dist");
const load = file => import(pathToFileURL(path.join(dist, file)));
const { REGROUP_RECORD_CAP, carryOverIds, inheritedFrom, regroupPrompt, sanitizeRegroup, selectRegroupInput } = await load("grouping.js");
const { localDay, openStorage } = await load("storage.js");
const { openConfigStore } = await load("config.js");
const { createScoutEngine, releaseIdleStorage, waitForBackgroundWork } = await load("engine.js");
const { createHandlers, createMcpServer } = await load("mcp/server.js");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 0, 10, 1, 0, 0);
const WINDOW = 30 * DAY;
const summary = (goal = "Clean a monthly sales export") => ({ goal, method: "Remove duplicates, normalise dates and check totals",
  output: "Clean workbook", conditions: "" });
const controls = async () => ({ detectionEnabled: true, recommendationEnabled: true });
const card = (name = "Sales export cleaning") => JSON.stringify({ name, definition: `${name}: same goal, method and output` });

async function temporary(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, cleanups };
}

async function storeFixture(t) {
  const { root, cleanups } = await temporary(t, "skillping-grouping-");
  let now = NOW;
  const filename = path.join(root, "scout.sqlite");
  const store = await openStorage({ filename, now: () => now, recommendationPace: () => "eager" });
  const db = new DatabaseSync(filename);
  cleanups.push(async () => { db.close(); store.close(); });
  let turn = 0;
  const add = async (task = "task-1", goal) => {
    const result = await store.addRecord({ codex_task_id: task, turn_id: `turn-${++turn}`, source: "realtime", occurred_at: now,
      expires_at: now + WINDOW, workspace_path: "E:/fixture", prompt: `Request number ${turn}`, summary: summary(goal) }, controls);
    return result.record_id;
  };
  const group = (name) => Number(db.prepare(`INSERT INTO workflows (state,prototype_json,last_seen_at,suppression,created_at,updated_at)
    VALUES('active',?,?,'none',?,?)`).run(card(name), now, now, now).lastInsertRowid);
  const assign = (recordIds, workflowId) => { for (const id of recordIds) db.prepare("UPDATE records SET workflow_id=? WHERE id=?").run(workflowId, id); };
  const membership = () => Object.fromEntries(db.prepare("SELECT id, workflow_id FROM records ORDER BY id").all().map(row => [row.id, row.workflow_id]));
  return { root, store, db, add, group, assign, membership, now: () => now, advance: ms => { now += ms; } };
}

/** A fake `codex exec` that answers the regroup prompt with `answer(prompt, args)`, or fails. */
function fakeCodex({ answer, exitCode = 0, hold } = {}) {
  const calls = [];
  const spawnProcess = (command, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { if (!child.closed) { child.closed = true; child.emit("close", null); } };
    let prompt = "";
    child.stdin.on("data", chunk => { prompt += chunk; });
    child.stdin.on("finish", async () => {
      calls.push({ command, args, prompt });
      if (hold) await hold;
      if (child.closed) return;
      if (exitCode === 0) await writeFile(args[args.indexOf("--output-last-message") + 1], JSON.stringify(answer(prompt, args)));
      child.closed = true;
      child.emit("close", exitCode);
    });
    return child;
  };
  return { spawnProcess, calls };
}
const everyRecordOneGroup = prompt => ({ groups: [{ card: null, name: "Sales export cleaning", definition: "Cleaning sales exports",
  members: [...prompt.matchAll(/^R(\d+) /gmu)].map(match => `R${match[1]}`) }] });

async function engineFixture(t, codex, settings = {}) {
  const { root, cleanups } = await temporary(t, "skillping-grouping-engine-");
  let now = NOW;
  const config = await openConfigStore(root, () => now);
  await config.updateConfig(current => ({ ...current, recommendation_pace: "eager", ...settings }));
  const engine = await createScoutEngine({ pluginRoot: runtime, dataDir: root, now: () => now, spawnProcess: codex.spawnProcess,
    fetch: async () => assert.fail("no online decision model in grouping checks") });
  cleanups.push(async () => { await waitForBackgroundWork(engine); await releaseIdleStorage(engine); });
  const handlers = createHandlers(engine);
  let count = 0;
  const stage = (task, prompt = `Clean the sales export number ${count + 1} as usual`) => {
    const turn = `turn-${++count}`;
    return handlers.stage_prompt({ session_id: task, turn_id: turn, prompt, cwd: "E:/fixture", model: "gpt-test-model" })
      .then(result => ({ turn, result }));
  };
  const db = () => new DatabaseSync(path.join(root, "scout.sqlite"));
  return { root, config, engine, handlers, stage, db, now: () => now, advance: ms => { now += ms; } };
}

test("the regroup sees every record up to the cap, then the newest records plus cards of older groups", () => {
  const records = Array.from({ length: 8 }, (_, index) => ({ id: index + 1, day: "2026-01-01", chat: "c1", summary: summary(), workflowId: index < 3 ? 1 : index < 5 ? 2 : null }));
  const groups = new Map([1, 2].map(id => [id, { id, name: `group ${id}`, definition: "", size: 2, examples: [] }]));
  const all = selectRegroupInput(records, groups, 8);
  assert.equal(all.records.length, 8);
  assert.equal(all.capped, false);
  assert.deepEqual(all.cards, []);
  const capped = selectRegroupInput(records, groups, 4);
  assert.deepEqual(capped.records.map(record => record.id), [5, 6, 7, 8], "GROUP_CAP: only the newest records are regrouped");
  assert.deepEqual(capped.cards.map(item => item.id), [1], "GROUP_CAP: a group whose records are all older appears as a card");
  assert.match(regroupPrompt(capped, 30), /4 most recent records/);
  assert.match(regroupPrompt(capped, 30), /- G1 "group 1"/);
  assert.equal(REGROUP_RECORD_CAP, 250);
});

test("regroup answers keep only known records and cards, each used once", () => {
  const groups = sanitizeRegroup({ groups: [
    { card: "G9", name: "a", definition: "", members: ["R1", "R2", "R77"] },
    { card: "G9", name: "b", definition: "", members: ["R2", "R3"] },
    { card: "G4", name: "c", definition: "", members: ["R99"] },
    { card: null, name: "", definition: "", members: [4] }
  ] }, [1, 2, 3, 4], [9]);
  assert.deepEqual(groups.map(group => group.members), [[1, 2], [3], [4]]);
  assert.deepEqual(groups.map(group => group.card), [9, null, null]);
  assert.equal(groups[2].name, "Repeated work");
  assert.throws(() => sanitizeRegroup({}, [1], []), /REGROUP_ANSWER_INVALID/);
});

test("ids carry over by overlap, cards first, each old id once", () => {
  const old = new Map([[1, [1, 2, 3]], [2, [4, 5]]]);
  const fresh = [
    { card: null, name: "", definition: "", members: [1, 2, 3, 4, 5] },
    { card: null, name: "", definition: "", members: [6] },
    { card: 7, name: "", definition: "", members: [8] }
  ];
  assert.deepEqual(carryOverIds(old, fresh), [1, null, 7], "GROUP_CARRY: an old id is used once");
  assert.deepEqual(carryOverIds(old, [{ card: null, name: "", definition: "", members: [4] }, { card: null, name: "", definition: "", members: [1, 2, 5] }]), [2, 1],
    "GROUP_CARRY: each fresh group takes the id it shares most with");
  assert.deepEqual(carryOverIds(new Map([[1, [1, 2, 3]]]), [{ card: null, name: "", definition: "", members: [1, 2] },
    { card: null, name: "", definition: "", members: [3] }]), [1, null], "GROUP_CARRY: a split keeps the old id on one side only");
  assert.deepEqual(inheritedFrom(old, [1, 2]), [1], "a fresh group inherits from groups it holds at least half of");
  assert.deepEqual(inheritedFrom(old, [1, 2, 4]), [1, 2]);
  assert.deepEqual(inheritedFrom(old, [1, 4]).sort(), [2]);
});

test("a daily regroup applies from scratch, carries ids and lets restrictions follow the work", async t => {
  const data = await storeFixture(t);
  const a = [await data.add("t1"), await data.add("t2"), await data.add("t1")];
  const b = [await data.add("t2", "Write release notes"), await data.add("t3", "Write release notes")];
  const loose = await data.add("t3", "Write release notes");
  const groupA = data.group("A"), groupB = data.group("B");
  data.assign(a, groupA);
  data.assign(b, groupB);
  data.db.prepare("UPDATE workflows SET suppression='permanent', suppression_reason='user', muted_at=? WHERE id=?").run(NOW, groupB);
  data.db.prepare("UPDATE workflows SET cooldown_until=? WHERE id=?").run(NOW + 5 * DAY, groupA);
  const day = localDay(NOW);
  assert.equal(await data.store.regroupDue(day), true);
  const snapshot = await data.store.beginRegroup(day);
  assert.equal(await data.store.regroupDue(day), false, "at most one regroup a day");
  assert.equal(await data.store.beginRegroup(day), undefined);
  assert.deepEqual(snapshot.input.records.map(record => record.id), [...a, ...b, loose]);
  const late = await data.add("t4", "Something new");
  const outcome = await data.store.applyRegroup(snapshot, [
    { card: null, name: "Release notes", definition: "Writing release notes", members: [...b, loose] },
    { card: null, name: "Sales cleaning", definition: "Cleaning exports", members: a.slice(0, 2) }
  ]);
  assert.deepEqual(outcome, { status: "applied", groups: 2, grouped: 5, ungrouped: 1 });
  const membership = data.membership();
  assert.deepEqual(a.map(id => membership[id]), [groupA, groupA, null], "from scratch: a record the regroup leaves out is ungrouped");
  assert.deepEqual([...b, loose].map(id => membership[id]), [groupB, groupB, groupB], "the id follows the larger overlap");
  assert.equal(membership[late], null, "a record created during the regroup keeps its state");
  const rows = Object.fromEntries(data.db.prepare("SELECT * FROM workflows").all().map(row => [row.id, row]));
  assert.equal(rows[groupB].suppression, "permanent");
  assert.equal(rows[groupA].cooldown_until, NOW + 5 * DAY);
  assert.equal(JSON.parse(rows[groupB].prototype_json).name, "Release notes", "the card is rewritten");
  assert.equal(await data.store.regroupDue(day), false);
  data.advance(DAY);
  assert.equal(await data.store.regroupDue(localDay(data.now())), true, "the record added during the regroup makes the next day due");
});

test("a fresh group holding most of a suppressed group's records inherits its suppression under a new id", async t => {
  const data = await storeFixture(t);
  const s = [await data.add("t1"), await data.add("t2")], other = [await data.add("t3", "Draft a weekly summary"), await data.add("t3", "Draft a weekly summary"), await data.add("t1", "Draft a weekly summary")];
  const suppressed = data.group("S"), larger = data.group("L");
  data.assign(s, suppressed);
  data.assign(other, larger);
  data.db.prepare("UPDATE workflows SET suppression='permanent', suppression_reason='covered', recommendation_silenced_by='owner/repo@skill' WHERE id=?").run(suppressed);
  const snapshot = await data.store.beginRegroup(localDay(NOW));
  await data.store.applyRegroup(snapshot, [{ card: null, name: "Merged", definition: "", members: [...s, ...other] }]);
  const row = data.db.prepare("SELECT * FROM workflows WHERE id=?").get(larger);
  assert.equal(data.membership()[s[0]], larger, "the merged group keeps the id it shares most records with");
  assert.equal(row.suppression, "permanent", "GROUP_INHERIT: suppression follows the work");
  assert.equal(row.suppression_reason, "covered", "GROUP_INHERIT: the suppression reason follows the work");
  assert.equal(row.recommendation_silenced_by, "owner/repo@skill", "GROUP_INHERIT: a baseline silence follows the work");
});

test("invalidated groups keep their records and a recommendation in flight defers the regroup", async t => {
  const data = await storeFixture(t);
  const kept = [await data.add("t1"), await data.add("t2")];
  const invalid = data.group("Wrong");
  data.assign(kept, invalid);
  data.db.prepare("UPDATE workflows SET state='invalidated' WHERE id=?").run(invalid);
  const fresh = await data.add("t3");
  const snapshot = await data.store.beginRegroup(localDay(NOW));
  assert.deepEqual(snapshot.input.records.map(record => record.id), [fresh], "records of an invalidated group are not regrouped");
  const target = data.group("Busy");
  data.db.prepare(`INSERT INTO dispatches (workflow_id, trigger_source, state, prompt_template_version, created_at, claimed_at)
    VALUES (?, 'realtime', 'dispatching', 1, ?, ?)`).run(target, NOW, NOW);
  assert.deepEqual(await data.store.applyRegroup(snapshot, [{ card: null, name: "x", definition: "", members: [fresh] }]), { status: "deferred" },
    "GROUP_DEFER: a recommendation in flight defers the regroup");
  assert.equal(data.membership()[fresh], null);
  assert.equal(await data.store.regroupDue(localDay(NOW)), true, "a deferred regroup can run again later the same day");
});

test("above the cap, older records keep their groups and can be continued through cards", async t => {
  const data = await storeFixture(t);
  const old = [await data.add("t1", "Old work"), await data.add("t2", "Old work")];
  const oldGroup = data.group("Old");
  data.assign(old, oldGroup);
  data.advance(1000);
  const recent = [await data.add("t1"), await data.add("t2"), await data.add("t3")];
  const snapshot = await data.store.beginRegroup(localDay(data.now()), 3);
  assert.deepEqual(snapshot.input.records.map(record => record.id), recent);
  assert.deepEqual(snapshot.input.cards.map(item => item.id), [oldGroup]);
  await data.store.applyRegroup(snapshot, [{ card: oldGroup, name: "Old continued", definition: "", members: [recent[0]] },
    { card: null, name: "New", definition: "", members: recent.slice(1) }]);
  const membership = data.membership();
  assert.deepEqual(old.map(id => membership[id]), [oldGroup, oldGroup], "older records are untouched");
  assert.equal(membership[recent[0]], oldGroup, "a card continues its group");
  assert.notEqual(membership[recent[1]], oldGroup);
});

test("the background regroup never blocks the turn, uses the turn's model and survives a failure", async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const codex = fakeCodex({ answer: everyRecordOneGroup, hold });
  const data = await engineFixture(t, codex);
  const first = await data.stage("task-a");
  assert.equal((await data.handlers.record_turn({ session_id: "task-a", turn_id: first.turn, kind: "record", summary: summary() })).status, "accepted");
  data.advance(DAY);
  const started = performance.now();
  const second = await data.stage("task-b");
  assert.ok(second.result.hookSpecificOutput, "the turn is staged while the regroup is still running");
  assert.equal((await data.handlers.record_turn({ session_id: "task-b", turn_id: second.turn, kind: "record", summary: summary() })).status, "accepted");
  assert.ok(performance.now() - started < 3000, "recording does not wait for the regroup");
  release();
  await waitForBackgroundWork(data.engine);
  assert.equal(codex.calls.length, 1);
  const args = codex.calls[0].args;
  assert.deepEqual(args.slice(args.indexOf("-m"), args.indexOf("-m") + 2), ["-m", "gpt-test-model"]);
  assert.ok(args.includes("--ephemeral") && args.includes("read-only"));
  const db = data.db();
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE workflow_id IS NOT NULL").get().n, 1); } finally { db.close(); }

  const failingCodex = fakeCodex({ exitCode: 1 });
  const failing = await engineFixture(t, failingCodex);
  const turn = await failing.stage("task-a");
  await failing.handlers.record_turn({ session_id: "task-a", turn_id: turn.turn, kind: "record", summary: summary() });
  failing.advance(DAY);
  const next = await failing.stage("task-b");
  await waitForBackgroundWork(failing.engine);
  assert.equal((await failing.handlers.record_turn({ session_id: "task-b", turn_id: next.turn, kind: "record", summary: summary() })).status, "accepted",
    "the turn keeps working after a failed regroup");
  const status = await failing.handlers.control({ command: "status" });
  assert.deepEqual(status.summary.health.codes, ["GROUPING_ERROR"]);
  for (let i = 0; i < 3; i++) { await failing.stage("task-b"); await waitForBackgroundWork(failing.engine); }
  assert.equal((await readFile(path.join(failing.root, "config.json"), "utf8")).includes("GROUPING_ERROR"), true);
  assert.equal(failingCodex.calls.length, 3, "GROUP_RETRY: a failed regroup runs again later the same day, at most three times");
  failing.advance(DAY);
  await failing.stage("task-b");
  await waitForBackgroundWork(failing.engine);
  assert.equal(failingCodex.calls.length, 4, "GROUP_RETRY: the next day starts again");
});

test("a group one record short is checked in the turn and recommends in that same turn", async t => {
  const codex = fakeCodex({ answer: everyRecordOneGroup });
  const data = await engineFixture(t, codex);
  for (const task of ["task-a", "task-b"]) {
    const { turn } = await data.stage(task);
    await waitForBackgroundWork(data.engine);
    assert.equal((await data.handlers.record_turn({ session_id: task, turn_id: turn, kind: "record", summary: summary() })).status, "accepted");
    data.advance(DAY);
  }
  const { turn } = await data.stage("task-c");
  await waitForBackgroundWork(data.engine);
  const check = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, kind: "record", summary: summary() });
  assert.equal(check.status, "check_required", "GROUP_NEAR: a group one record short is checked in the turn");
  assert.match(check.instructions, /- G1 "Sales export cleaning" \(2 records\)/);
  const wrong = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, belongs_to: 99 });
  assert.equal(wrong.code, "UNKNOWN_GROUP");
  assert.equal(wrong.retry_allowed, true);
  const yes = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, belongs_to: 1 });
  assert.equal(yes.status, "accepted");
  const instructions = JSON.parse(yes.recommendation_instructions);
  assert.equal(instructions.work.name, "Sales export cleaning");
  assert.equal(instructions.work.examples.length, 3);
  assert.ok(instructions.finish_call.arguments.recommendation_id);

  data.advance(DAY);
  const other = await engineFixture(t, fakeCodex({ answer: everyRecordOneGroup }));
  for (const task of ["task-a", "task-b"]) {
    const { turn: id } = await other.stage(task);
    await waitForBackgroundWork(other.engine);
    await other.handlers.record_turn({ session_id: task, turn_id: id, kind: "record", summary: summary() });
    other.advance(DAY);
  }
  const no = await other.stage("task-c");
  await waitForBackgroundWork(other.engine);
  assert.equal((await other.handlers.record_turn({ session_id: "task-c", turn_id: no.turn, kind: "record", summary: summary("Plan a trip") })).status, "check_required");
  const declined = await other.handlers.record_turn({ session_id: "task-c", turn_id: no.turn, belongs_to: null });
  assert.equal(declined.status, "accepted");
  assert.equal(declined.recommendation_instructions, undefined, "a different piece of work stays unassigned and quiet");
});

test("records the daily regroup has not sorted yet join the in-turn check, so the threshold turn still recommends", async t => {
  // Today's regroup never finishes (its call fails), so nothing has been sorted today.
  const data = await engineFixture(t, fakeCodex({ exitCode: 1 }));
  const record = async (task, work = summary()) => {
    const { turn } = await data.stage(task);
    await waitForBackgroundWork(data.engine);
    return { turn, result: await data.handlers.record_turn({ session_id: task, turn_id: turn, kind: "record", summary: work }) };
  };
  await record("task-a");
  await record("task-b", { goal: "Write release notes for a mobile app version", method: "List user-facing changes by feature and fix",
    output: "Release announcement text", conditions: "" });
  assert.equal((await record("task-b")).result.status, "accepted", "two records are not yet the pace");
  const db = data.db();
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE workflow_id IS NULL").get().n, 3); } finally { db.close(); }
  const { turn, result } = await record("task-c");
  assert.equal(result.status, "check_required", "GROUP_UNSORTED: two similar unsorted records reach the pace together with this one");
  assert.match(result.instructions, /Earlier records not yet in any group:\n- R1 /u);
  assert.doesNotMatch(result.instructions, /- R2 /u, "GROUP_UNSORTED: dissimilar unsorted work is not listed");
  assert.match(result.instructions, /"new" when it is none of the groups/u);
  const unlisted = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, belongs_to: "new", also: [2] });
  assert.equal(unlisted.code, "UNKNOWN_GROUP", "GROUP_UNSORTED: only listed records can join");
  const started = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, belongs_to: "new", also: ["R1", 3] });
  assert.equal(started.status, "accepted");
  assert.ok(started.recommendation_instructions, "GROUP_UNSORTED: the new group reaches the pace in this turn and recommends");
  const after = data.db();
  try {
    const rows = after.prepare("SELECT id, workflow_id FROM records ORDER BY id").all();
    assert.equal(rows[0].workflow_id, rows[3].workflow_id);
    assert.equal(rows[2].workflow_id, rows[3].workflow_id);
    assert.notEqual(rows[0].workflow_id, null);
    assert.equal(rows[1].workflow_id, null, "the release notes stay unsorted");
  } finally { after.close(); }
});

test("an existing group short by more than one can be completed with similar unsorted records in the turn", async t => {
  const data = await engineFixture(t, fakeCodex({ exitCode: 1 }), { recommendation_pace: "balanced" });
  const ids = [];
  for (const task of ["task-a", "task-b", "task-a", "task-b"]) {
    const { turn } = await data.stage(task);
    await waitForBackgroundWork(data.engine);
    await data.handlers.record_turn({ session_id: task, turn_id: turn, kind: "record", summary: summary() });
    ids.push(turn);
  }
  // Two records are in a group; the other two arrived after the last regroup.
  const db = data.db();
  try {
    const group = Number(db.prepare(`INSERT INTO workflows (state,prototype_json,last_seen_at,suppression,created_at,updated_at)
      VALUES('active',?,?,'none',?,?)`).run(JSON.stringify({ name: "Sales export cleaning", definition: "Cleaning sales exports" }), NOW, NOW, NOW).lastInsertRowid);
    db.prepare("UPDATE records SET workflow_id=? WHERE id IN (1,2)").run(group);
  } finally { db.close(); }
  const { turn } = await data.stage("task-c");
  await waitForBackgroundWork(data.engine);
  const check = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, kind: "record", summary: summary() });
  assert.equal(check.status, "check_required", "GROUP_UNSORTED: the group is checked though it is two records short");
  assert.match(check.instructions, /- G1 "Sales export cleaning" \(2 records\)/u);
  const yes = await data.handlers.record_turn({ session_id: "task-c", turn_id: turn, belongs_to: 1, also: [3, 4] });
  assert.ok(yes.recommendation_instructions, "GROUP_UNSORTED: five records in three chats recommend in this turn");
});

test("once today's regroup has finished, records it left unsorted no longer join the in-turn check", async t => {
  const data = await engineFixture(t, fakeCodex({ answer: () => ({ groups: [] }) }));
  for (const task of ["task-a", "task-b", "task-c"]) {
    const { turn } = await data.stage(task);
    await waitForBackgroundWork(data.engine);
    const result = await data.handlers.record_turn({ session_id: task, turn_id: turn, kind: "record", summary: summary() });
    assert.equal(result.status, "accepted", "GROUP_UNSORTED_GATE: after today's regroup, unsorted records are not offered");
  }
});

test("a wrong id is a correctable error, and summaries keep the work but not private details", async t => {
  const data = await engineFixture(t, fakeCodex({ answer: everyRecordOneGroup }));
  const { turn } = await data.stage("chat-1", "Screen these résumés for the backend role against our hiring rubric");
  const swapped = await data.handlers.record_turn({ session_id: turn, turn_id: "chat-1", kind: "skip" });
  assert.equal(swapped.status, "invalid", "GROUP_WRONG_ID: a wrong id is not silently ignored");
  assert.equal(swapped.code, "UNKNOWN_TURN");
  assert.equal(swapped.retry_allowed, true);
  assert.match(swapped.instructions, new RegExp(`session_id="chat-1" turn_id="${turn}"`));
  const contact = await data.handlers.record_turn({ session_id: "chat-1", turn_id: turn, kind: "record",
    summary: { ...summary("Screen résumés for an engineering role"), conditions: "Send the shortlist to jane.doe@example.com" } });
  assert.equal(contact.code, "PRIVATE_DETAIL", "GROUP_PRIVACY: a contact detail is rejected");
  const kept = await data.handlers.record_turn({ session_id: "chat-1", turn_id: turn, kind: "record",
    summary: { goal: "Screen résumés for an engineering role", method: "Score each candidate against a hiring rubric and rank them",
      output: "Ranked shortlist with reasons", conditions: "Role requirements and rubric" } });
  assert.equal(kept.status, "accepted", "GROUP_PRIVACY: work about people is recorded without their details");
  const { turn: quoted } = await data.stage("chat-2", "Please normalise the quarterly revenue workbook and flag the missing invoices");
  const excerpt = await data.handlers.record_turn({ session_id: "chat-2", turn_id: quoted, kind: "record",
    summary: { ...summary(), goal: "Please normalise the quarterly revenue workbook and flag the missing invoices" } });
  assert.equal(excerpt.code, "PROMPT_EXCERPT");
  for (let i = 0; i < 2; i++) await data.handlers.record_turn({ session_id: "chat-2", turn_id: quoted, kind: "nonsense" });
  assert.equal((await data.handlers.record_turn({ session_id: "chat-2", turn_id: quoted, kind: "skip" })).status, "ignored",
    "after the correction budget the turn stops");
});

test("the recording instructions stay short and the tool list carries no review path", async t => {
  const data = await engineFixture(t, fakeCodex({ answer: everyRecordOneGroup }));
  const { result } = await data.stage("task-a");
  const context = result.hookSpecificOutput.additionalContext;
  assert.ok(context.length < 1000, `recording instructions are ${context.length} characters`);
  assert.match(context, /record_turn/);
  const server = createMcpServer(data.engine);
  const names = Object.keys(server._registeredTools ?? {});
  if (names.length) assert.deepEqual(names.sort(), ["claim_dispatch", "control", "finish_recommendation", "record_turn", "stage_prompt"]);
});

test("a version 6 database migrates its observations into records and keeps groups, feedback and recommendation history", async t => {
  const { root, cleanups } = await temporary(t, "skillping-grouping-migrate-");
  const filename = path.join(root, "scout.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec("PRAGMA journal_mode = WAL;");
  legacy.exec(await readFile(path.join(runtime, "scripts/fixtures/storage-v6.sql"), "utf8"));
  const prototype = JSON.stringify({ core_goal: "Clean monthly sales exports", input_roles: ["Export"], output: "Clean workbook",
    essential_steps: ["Deduplicate", "Normalise dates"], variable_slots: [], scope: "global" });
  const insertWorkflow = legacy.prepare(`INSERT INTO workflows (id, scope_kind, scope_value, state, prototype_json, prototype_version, representatives_json,
    last_seen_at, cooldown_until, suppression, suppression_reason, created_at, updated_at) VALUES (?, 'global', NULL, ?, ?, 3, '[]', ?, ?, ?, ?, ?, ?)`);
  insertWorkflow.run(4, "confirmed", prototype, NOW, NOW + DAY, "none", null, NOW, NOW);
  insertWorkflow.run(7, "forming", prototype, NOW, null, "permanent", "user", NOW, NOW);
  const fingerprint = JSON.stringify({ core_goal: "Clean a sales export", input_roles: ["Monthly export"], output: "Workbook",
    essential_steps: ["Deduplicate rows"], scope: "global" });
  for (let i = 1; i <= 3; i++) {
    legacy.prepare(`INSERT INTO prompts (id, codex_task_id, turn_id, source, occurred_at, expires_at, body) VALUES (?, ?, ?, 'realtime', ?, ?, ?)`)
      .run(i, `task-${i}`, `turn-${i}`, NOW - i * 1000, NOW + WINDOW, `prompt ${i}`);
    legacy.prepare("INSERT INTO episodes (id, codex_task_id, started_at, last_seen_at) VALUES (?, ?, ?, ?)").run(i, `task-${i}`, NOW - i * 1000, NOW);
    legacy.prepare(`INSERT INTO observations (id, prompt_id, episode_id, position, relation, fingerprint_json, extractor_version, created_at)
      VALUES (?, ?, ?, 0, 'new', ?, 3, ?)`).run(i, i, i, fingerprint, NOW - i * 1000);
    legacy.prepare(`INSERT INTO episode_workflows (episode_id, workflow_id, observation_id, capability_json, relevance_order) VALUES (?, ?, ?, ?, 0)`)
      .run(i, i === 3 ? 7 : 4, i, prototype);
  }
  legacy.prepare(`INSERT INTO dispatches (id, workflow_id, triggered_by_episode_id, trigger_source, state, prompt_template_version, created_at, finished_at)
    VALUES (1, 4, 1, 'realtime', 'dispatched', 1, ?, ?)`).run(NOW - 10, NOW - 5);
  legacy.prepare(`INSERT INTO recommendation_requests (id, dispatch_id, cwd, prototype_json, completed_at, recommendation_count) VALUES ('r1', 1, 'E:/w', ?, ?, 2)`)
    .run(prototype, NOW - 5);
  legacy.close();
  const store = await openStorage({ filename, now: () => NOW });
  cleanups.push(async () => store.close());
  const db = new DatabaseSync(filename);
  cleanups.push(async () => db.close());
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
  const records = db.prepare("SELECT r.workflow_id, r.summary_json, p.turn_id FROM records r JOIN prompts p ON p.id=r.prompt_id ORDER BY p.id").all();
  assert.deepEqual(records.map(row => [row.turn_id, row.workflow_id]), [["turn-1", 4], ["turn-2", 4], ["turn-3", 7]],
    "GROUP_MIGRATION: migrated records keep their groups");
  assert.deepEqual(JSON.parse(records[0].summary_json), { goal: "Clean a sales export", method: "Deduplicate rows", output: "Workbook", conditions: "Inputs: Monthly export" });
  const workflows = Object.fromEntries(db.prepare("SELECT * FROM workflows").all().map(row => [row.id, row]));
  assert.equal(workflows[4].state, "active");
  assert.equal(workflows[4].cooldown_until, NOW + DAY);
  assert.equal(workflows[7].suppression_reason, "user");
  assert.equal(JSON.parse(workflows[4].prototype_json).name, "Clean monthly sales exports");
  assert.deepEqual(db.prepare("SELECT id, workflow_id, triggered_codex_task_id, state FROM dispatches").all().map(row => ({ ...row })),
    [{ id: 1, workflow_id: 4, triggered_codex_task_id: "task-1", state: "dispatched" }]);
  assert.equal(db.prepare("SELECT recommendation_count FROM recommendation_requests WHERE id='r1'").get().recommendation_count, 2);
  for (const table of ["observations", "episodes", "episode_workflows", "payload_measurements"]) {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table), undefined, `${table} is removed`);
  }
  assert.equal(await store.regroupDue(localDay(NOW)), true, "migrated history is regrouped with the new method on the first day");
  assert.equal((await store.getStatusCounts()).records, 3);
});
