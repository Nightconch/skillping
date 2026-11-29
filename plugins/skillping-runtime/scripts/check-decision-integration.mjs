import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openConfigStore } from "../dist/config.js";
import { createScoutEngine, releaseIdleStorage, waitForBackgroundWork } from "../dist/engine.js";

// The optional Sqwish decision model answers one question before a turn: does this request hold
// reusable work. Grouping itself runs in the daily regroup with Codex (check-grouping.mjs).
const NOW = 1_792_454_400_000;

async function isolated(t) {
  const root = await mkdtemp(path.join(tmpdir(), "skillping-decision-"));
  t.after(() => removeFixture(root));
  return root;
}

async function removeFixture(root) {
  assert.equal(path.dirname(root), path.resolve(tmpdir()));
  assert.ok(path.basename(root).startsWith("skillping-decision-"));
  await rm(root, { recursive: true, force: true });
}

const summary = { goal: "Deliver an approved change", method: "Inspect dependencies, implement the design and verify behavior",
  output: "Working implementation", conditions: "" };
const promptCount = root => {
  const file = path.join(root, "scout.sqlite");
  try { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare("SELECT COUNT(*) AS n FROM prompts").get().n; } finally { db.close(); } }
  catch { return 0; }
};

test("decision configuration starts disabled and without inferred thresholds", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  assert.equal(config.readConfig().decision_model?.enabled, false);
  assert.equal(config.readConfig().decision_model.allow_external, false);
  assert.equal(config.readConfig().decision_model.api_key, "");
  assert.equal(config.readConfig().decision_model.existence, null);
  assert.equal("matching" in config.readConfig().decision_model, false);
  await assert.rejects(config.updateConfig(current => ({ ...current, decision_model: {
    ...current.decision_model, precheck_timeout_ms: Infinity
  } })));
  await assert.rejects(config.updateConfig(current => ({ ...current, decision_model: {
    ...current.decision_model, api_key: 42
  } })));
});

test("configuration written by the matching versions still loads and drops the retired matching fields", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  const saved = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));
  saved.decision_model = { ...saved.decision_model, match_timeout_ms: 5000, matching: { threshold: 0.5 }, existence: { threshold: 0.6 } };
  await writeFile(path.join(root, "config.json"), JSON.stringify(saved));
  const loaded = await config.refreshConfig();
  assert.equal(loaded.health.codes.config, undefined);
  assert.deepEqual(loaded.decision_model.existence, { threshold: 0.6 });
  assert.equal("matching" in loaded.decision_model || "match_timeout_ms" in loaded.decision_model, false);
  await config.updateConfig(current => ({ ...current, intro_seen: true }));
  const rewritten = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));
  assert.equal("matching" in rewritten.decision_model, false);
});

test("direct config keys are trimmed, persisted and optional for existing configurations", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  const revision = config.readConfig().decision_revision;
  await config.updateConfig(current => ({ ...current, decision_model: {
    ...current.decision_model, api_key: "  config-only-key  "
  } }));
  assert.equal(config.readConfig().decision_model.api_key, "config-only-key");
  assert.equal(config.readConfig().decision_revision, revision + 1);
  assert.equal((await openConfigStore(root, () => NOW)).readConfig().decision_model.api_key, "config-only-key");
  await config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, api_key: "   " } }));
  assert.equal(config.readConfig().decision_model.api_key, "");
  const saved = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));
  delete saved.decision_model.api_key;
  await writeFile(path.join(root, "config.json"), JSON.stringify(saved));
  assert.equal((await config.refreshConfig()).decision_model.api_key, "");
});

test("precheck allows five seconds and the native Hook leaves time to return", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  assert.equal(config.readConfig().decision_model.precheck_timeout_ms, 5000);
  await config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, precheck_timeout_ms: 5000 } }));
  await assert.rejects(config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, precheck_timeout_ms: 5001 } })));
  const manifest = JSON.parse(await readFile(new URL("../../skillping/hooks/hooks.json", import.meta.url), "utf8"));
  const hook = manifest.hooks.UserPromptSubmit[0].hooks[0];
  assert.ok(hook.timeout * 1000 > config.readConfig().decision_model.precheck_timeout_ms);
});

test("decision thresholds no longer require version calibration and discard legacy fields", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  await config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model,
    existence: { threshold: 0.7 }
  } }));
  assert.deepEqual(config.readConfig().decision_model.existence, { threshold: 0.7 });
  await config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model,
    existence: { threshold: 0.8, model_version: "old-version", criteria_version: 1 }
  } }));
  assert.deepEqual(config.readConfig().decision_model.existence, { threshold: 0.8 });
  await assert.rejects(config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model,
    existence: { threshold: 0.7, api_key: "never-store-credentials" }
  } })));
});

const thresholds = { threshold: 0.8 };
const response = answers => new Response(JSON.stringify({ model: "kettei-fat", version: "fixture-v1", answers,
  usage: { input_tokens: 10, output_tokens: 0, tokenizer: { name: "fixture", revision: "1" } },
  timing_ms: { render: 1, score: 1, load: 0 } }));
const noul = probability => ({ type: "noul", noul: probability });

async function engineFixture(t, fetch, settings = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "skillping-decision-"));
  let now = NOW;
  const config = await openConfigStore(root, () => now);
  await config.updateConfig(current => ({ ...current, recommendation_enabled: false, decision_model: {
    ...current.decision_model, enabled: true, allow_external: true, api_key: "fixture-key",
    existence: thresholds, ...settings
  } }));
  const engine = await createScoutEngine({ pluginRoot: fileURLToPath(new URL("../", import.meta.url)), dataDir: root,
    now: () => now, spawnProcess: spawn, fetch });
  t.after(async () => {
    await waitForBackgroundWork(engine);
    await engine.control({ command: "disable_detection" });
    await releaseIdleStorage(engine);
    await removeFixture(root);
  });
  const stage = (turn = "turn-1", prompt = "Carry out the requested change and verify its behavior.") => engine.stagePrompt({
    session_id: "task-1", turn_id: turn, prompt, cwd: "E:/fixture/workspace", model: "host-model"
  });
  const record = (turn = "turn-1") => engine.recordTurn({ session_id: "task-1", turn_id: turn, kind: "record", summary });
  return { root, config, engine, stage, record, now: () => now };
}

test("direct config keys drive the precheck, reload edits and remain private", async t => {
  const keys = ["precheck-config-secret", "rotated-config-secret"];
  const headers = [];
  const outputs = [];
  const data = await engineFixture(t, async (_url, init) => {
    headers.push(new Headers(init.headers).get("authorization"));
    assert.ok(keys.every(key => !init.body.includes(key)));
    return response(Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map(id => [id, noul(1)])));
  }, { api_key: keys[0] });
  outputs.push(await data.stage());
  assert.ok(outputs[0].hookSpecificOutput);
  await data.config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, api_key: keys[1] } }));
  outputs.push(await data.stage("turn-2", "Carry out another requested change and verify it."));
  assert.ok(outputs[1].hookSpecificOutput);
  assert.deepEqual(headers, keys.map(key => `Bearer ${key}`));
  outputs.push(await data.record("turn-2"));
  outputs.push(await data.engine.control({ command: "status" }));
  outputs.push(await data.engine.control({ command: "help" }));
  const changedPace = await data.engine.control({ command: "set_recommendation_pace", pace: "cautious" });
  outputs.push(changedPace);
  assert.equal(changedPace.status, "ok");
  assert.equal(changedPace.summary.recommendation_pace, "cautious");
  assert.equal((await openConfigStore(data.root, data.now)).readConfig().recommendation_pace, "cautious");
  assert.ok(keys.every(key => !JSON.stringify(outputs).includes(key)));
  assert.equal(JSON.parse(await readFile(path.join(data.root, "config.json"), "utf8")).decision_model.api_key, keys[1]);
  for (const name of await readdir(data.root)) {
    if (name === "config.json") continue;
    const bytes = await readFile(path.join(data.root, name));
    assert.ok(keys.every(key => !bytes.includes(Buffer.from(key))), `credential persisted in ${name}`);
  }
});

test("missing or blank config keys keep the precheck local", async t => {
  for (const api_key of ["", "   "]) {
    const data = await engineFixture(t, async () => assert.fail("a blank config key must not send a request"), { api_key });
    assert.ok((await data.stage()).hookSpecificOutput);
    assert.equal((await data.record()).status, "accepted");
  }
});

test("direct config keys survive record clearing while the local data key is deleted", async t => {
  const root = await isolated(t);
  const config = await openConfigStore(root, () => NOW);
  await config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, api_key: "retained-connection-key" } }));
  const connection = config.readConfig().decision_model;
  await writeFile(path.join(root, "key.dpapi"), "fixture-data-key");
  const engine = await createScoutEngine({ pluginRoot: fileURLToPath(new URL("../", import.meta.url)), dataDir: root,
    now: () => NOW, spawnProcess: spawn });
  try {
    const confirmation = await engine.control({ command: "request_clear", session_id: "clear-key-task" });
    assert.equal(confirmation.status, "confirmation_required");
    assert.match(confirmation.message, /数据密钥/);
    assert.match(confirmation.message, /API Key/);
    const result = await engine.control({ command: "confirm_clear", session_id: "clear-key-task", confirmation_token: confirmation.confirmation_token });
    assert.equal(result.status, "ok");
    assert.match(result.message, /API Key/);
    assert.deepEqual((await config.refreshConfig()).decision_model, connection);
    await assert.rejects(readFile(path.join(root, "key.dpapi")), { code: "ENOENT" });
    assert.equal(JSON.stringify([confirmation, result]).includes(connection.api_key), false);
  } finally {
    await engine.control({ command: "disable_detection" });
    await releaseIdleStorage(engine);
  }
});

test("precheck consumes a valid response after the former two-second Hook limit", async t => {
  const data = await engineFixture(t, async (_url, init) => {
    await delay(2200, undefined, { signal: init.signal });
    return response({ reusable_work: noul(0.1) });
  });
  assert.equal(Boolean((await data.stage()).hookSpecificOutput), false);
});

test("valid probabilities are adopted without a response version or when its version changes", async t => {
  for (const version of [undefined, "a-new-version"]) {
    const transport = async (_url, init) => new Response(JSON.stringify({ model: "kettei-fat", ...(version ? { version } : {}),
      answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map(id => [id, noul(0.1)])) }));
    const negative = await engineFixture(t, transport);
    assert.equal(Boolean((await negative.stage()).hookSpecificOutput), false, "a valid negative precheck must be used");
  }
});

test("existence false suppresses extraction while failure returns original host instructions", async t => {
  const low = await engineFixture(t, async () => response({ reusable_work: noul(0.1) }));
  assert.equal((await low.stage()).hookSpecificOutput, undefined);
  assert.equal((await low.record()).status, "ignored");
  assert.equal(promptCount(low.root), 0);
  const failed = await engineFixture(t, async () => { throw new Error("fixture vendor failure"); });
  assert.ok((await failed.stage()).hookSpecificOutput.additionalContext.includes("record_turn"));
});

test("disabled, unpermitted, unset thresholds and private inputs remain local", async t => {
  const never = async () => assert.fail("private or disabled content must not leave the process");
  for (const settings of [{ enabled: false }, { allow_external: false }, { existence: null }]) {
    const data = await engineFixture(t, never, settings);
    assert.ok((await data.stage()).hookSpecificOutput);
  }
  const privateData = await engineFixture(t, never);
  assert.ok((await privateData.stage("private", "Review C:/private/customer.csv and describe its structure.")).hookSpecificOutput);
});

test("Hook total deadline includes a stalled response body and still returns fallback instructions", async t => {
  const data = await engineFixture(t, async () => new Response(new ReadableStream({ start() {} })), { precheck_timeout_ms: 20 });
  const result = await Promise.race([data.stage(), new Promise((_, reject) => setTimeout(() => reject(new Error("Hook failed to return within its budget")), 1700))]);
  assert.ok(result.hookSpecificOutput);
});

test("reused Hook identifiers cannot substitute a safe gate for cached private content", async t => {
  let calls = 0;
  const data = await engineFixture(t, async () => { calls++; return response({ reusable_work: noul(1) }); });
  await data.stage("same-turn", "Review C:/private/customer.csv and describe its structure.");
  assert.equal(Boolean((await data.stage("same-turn", "Describe a public data validation procedure.")).hookSpecificOutput), false);
  assert.equal(calls, 0);
});

test("existence decisions are recomputed after a decision configuration revision", async t => {
  let calls = 0;
  const data = await engineFixture(t, async () => response({ reusable_work: noul(++calls === 1 ? 1 : 0) }));
  assert.ok((await data.stage()).hookSpecificOutput);
  await data.config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, enabled: false } }));
  await data.config.updateConfig(current => ({ ...current, decision_model: { ...current.decision_model, enabled: true } }));
  assert.equal(Boolean((await data.stage()).hookSpecificOutput), false);
  assert.equal(calls, 2);
});

test("the Hook returns fallback within its total budget even when configuration reads are slow", async t => {
  const data = await engineFixture(t, async () => new Response(new ReadableStream({ start() {} })), { precheck_timeout_ms: 5000 });
  const original = fsPromises.readFile;
  try {
    fsPromises.readFile = async (file, ...args) => {
      if (path.resolve(String(file)) === path.join(data.root, "config.json")) await delay(250);
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    const pending = data.stage();
    try {
      const result = await Promise.race([pending, delay(5900).then(() => assert.fail("config and decision I/O exceeded the Hook budget"))]);
      assert.ok(result.hookSpecificOutput);
    } finally { await pending; }
  } finally { fsPromises.readFile = original; syncBuiltinESMExports(); }
});

test("a timed-out Hook continuation cannot recreate a turn after the host skips it", async t => {
  const data = await engineFixture(t, async () => assert.fail("expired Hook must not request a decision"));
  const original = fsPromises.readFile;
  const first = Promise.withResolvers();
  const third = Promise.withResolvers();
  let reads = 0;
  try {
    fsPromises.readFile = async (file, ...args) => {
      if (path.resolve(String(file)) === path.join(data.root, "config.json")) {
        reads++;
        if (reads === 1) await first.promise;
        if (reads === 3) await third.promise;
      }
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    assert.ok((await data.stage()).hookSpecificOutput);
    const skipped = data.engine.recordTurn({ session_id: "task-1", turn_id: "turn-1", kind: "skip" });
    first.resolve();
    assert.equal((await skipped).status, "accepted");
    third.resolve();
    assert.equal((await data.engine.recordTurn({ session_id: "task-1", turn_id: "turn-1", kind: "skip" })).status, "ignored");
  } finally { first.resolve(); third.resolve(); fsPromises.readFile = original; syncBuiltinESMExports(); }
});
