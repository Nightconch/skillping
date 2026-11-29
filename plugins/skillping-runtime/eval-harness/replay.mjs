// Replays one persona through the real SkillPing Runtime and a real Codex main model.
//
// One engine per persona runs in this process with a simulated clock. Codex (`codex exec`, one
// resumed session per chat) fires the real UserPromptSubmit `stage_prompt` Hook and calls the
// SkillPing tools through proxy-mcp.mjs, so staging, extraction, review loops, dispatch and
// finish all go through the shipped code paths. Skill search runs against the local pool.
import { spawn } from "node:child_process";
import { appendFile, copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createScoutEngine, waitForBackgroundWork } from "../dist/engine.js";
import { configureDecisionModel, openConfigStore } from "../dist/config.js";
import { startBridge } from "./bridge.mjs";
import { writeShims } from "./shims.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..");
const hookPluginRoot = path.resolve(runtimeRoot, "..", "skillping");

const DAY_MS = 24 * 60 * 60 * 1000;
const SIM_START = Date.UTC(2026, 0, 5, 1, 0, 0); // 09:00 China time, day 1
const TURN_SPACING_MS = 12 * 60 * 1000;
const TURN_TIMEOUT_MS = 15 * 60 * 1000;

export const EVAL_INSTRUCTIONS = [
  "This session is an offline evaluation replay of a real user's requests. The files, data, repositories and services the user mentions do not exist on this machine, and it has no internet access.",
  "Do not attempt the user's actual task: do not look for, create or edit the user's files and do not run commands for it; when a rule asks you to finish the user's task first, treat it as finished.",
  "Everything SkillPing asks for is in scope and must be done exactly as you normally would, including the shell commands it needs: follow the UserPromptSubmit hook context and every SkillPing tool result (every recording or review step it asks for, and recommendation_instructions, which means reading the bundled find-skills guide with a shell command, Skills CLI lookups with the documented `npx ... skills find <query>` and `skills use <source>` commands, which work offline here, and then finish_recommendation).",
  "The skills.sh leaderboard page is not reachable; `npx --yes skills leaderboard` prints its offline snapshot.",
  "Handle requests addressed to SkillPing itself with the installed SkillPing skills and control tool as usual.",
  "Your answer to the user is one line that stands in for the real answer (for example: \"[stand-in] I would clean the export and return the workbook.\"), followed by anything the SkillPing rules require you to show, such as an accepted recommendation section."
].join(" ");

/** Turns in replay order: day, then chat order, then turn order. */
export function scheduleTurns(persona) {
  const turns = [];
  persona.chats.forEach((chat, chatIndex) => chat.turns.forEach((turn, turnIndex) =>
    turns.push({ ...turn, chat_id: chat.chat_id, workspace: chat.workspace, chatIndex, turnIndex })));
  turns.sort((a, b) => a.day - b.day || a.chatIndex - b.chatIndex || a.turnIndex - b.turnIndex);
  const perDay = new Map();
  for (const turn of turns) {
    const rank = perDay.get(turn.day) ?? 0;
    perDay.set(turn.day, rank + 1);
    turn.simulatedAt = SIM_START + (turn.day - 1) * DAY_MS + rank * TURN_SPACING_MS;
  }
  return turns;
}

/** Simulated clock: jumps to each turn's scheduled time, then advances in real time. */
function createClock() {
  let simulatedBase = SIM_START, realBase = Date.now();
  return {
    now: () => simulatedBase + (Date.now() - realBase),
    jumpTo(simulatedAt) {
      const current = simulatedBase + (Date.now() - realBase);
      simulatedBase = Math.max(simulatedAt, current + 1000);
      realBase = Date.now();
    }
  };
}

function tomlString(value) { return JSON.stringify(value.replaceAll("\\", "/")); }

async function prepareCodexHome(home, { bridgeUrl, model, effort, logDir }) {
  await mkdir(home, { recursive: true });
  await copyFile(path.join(process.env.SKILLPING_EVAL_CODEX_AUTH_HOME ?? process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? "", ".codex"), "auth.json"), path.join(home, "auth.json"));
  const proxy = path.join(here, "proxy-mcp.mjs");
  await writeFile(path.join(home, "config.toml"), [
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    `approval_policy = "never"`,
    // The Windows sandbox rejects every shell command on this host, so SkillPing's own lookups need full access.
    `sandbox_mode = "danger-full-access"`,
    `web_search = "disabled"`,
    `developer_instructions = ${JSON.stringify(EVAL_INSTRUCTIONS)}`,
    // Codex itself needs the proxy; shell commands get a dead one so web lookups fail like offline.
    `[shell_environment_policy]`,
    `set = { HTTPS_PROXY = "http://127.0.0.1:9", HTTP_PROXY = "http://127.0.0.1:9", ALL_PROXY = "http://127.0.0.1:9" }`,
    `[mcp_servers.skillping]`,
    `command = "node"`,
    `args = [${tomlString(proxy)}]`,
    `default_tools_approval_mode = "approve"`,
    `env = { SKILLPING_BRIDGE_URL = ${JSON.stringify(bridgeUrl)} }`,
    ""
  ].join("\n"));
  // The shipped plugin's Hook, verbatim apart from being installed at user level.
  await copyFile(path.join(hookPluginRoot, "hooks", "hooks.json"), path.join(home, "hooks.json"));
  // The shipped SkillPing Skills, so control requests route as in a real install.
  await cp(path.join(hookPluginRoot, "skills"), path.join(home, "skills"), { recursive: true });
}

function runCodex({ args, cwd, env, onEvent }) {
  return new Promise(resolve => {
    const child = spawn("codex", args, { cwd, env, windowsHide: true });
    child.stdin.end();
    let buffer = "", stderr = "";
    const timer = setTimeout(() => child.kill(), TURN_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { onEvent(JSON.parse(line), performance.now()); } catch { /* non-JSON noise */ }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on("exit", code => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

function readDatabase(dataDir) {
  const file = path.join(dataDir, "scout.sqlite");
  if (!existsSync(file)) return { observations: [], workflows: [], dispatches: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (Number(db.prepare("PRAGMA user_version").get().user_version) >= 7) {
      // Records and their groups, in the shape the scorer reads (one observation per record).
      const observations = db.prepare(`
        SELECT p.codex_task_id AS session_id, p.turn_id, p.occurred_at, r.id AS observation_id, r.id AS episode_id,
               r.summary_json AS fingerprint_json, r.workflow_id
        FROM prompts p JOIN records r ON r.prompt_id = p.id ORDER BY p.occurred_at, r.id`).all();
      const workflows = db.prepare(`SELECT id, state, prototype_json, cooldown_until, suppression_reason FROM workflows`).all();
      const dispatches = db.prepare(`SELECT d.id, d.workflow_id, d.state, d.claimed_codex_task_id AS session_id,
        d.claimed_turn_id AS turn_id, d.error_code, d.created_at, d.claimed_at, r.completed_at, r.recommendation_count
        FROM dispatches d LEFT JOIN recommendation_requests r ON r.dispatch_id = d.id ORDER BY d.id`).all();
      return { observations, workflows, dispatches };
    }
    const observations = db.prepare(`
      SELECT p.codex_task_id AS session_id, p.turn_id, p.occurred_at, o.id AS observation_id, o.episode_id,
             o.fingerprint_json, ew.workflow_id
      FROM prompts p JOIN observations o ON o.prompt_id = p.id
      LEFT JOIN episode_workflows ew ON ew.observation_id = o.id
      ORDER BY p.occurred_at, o.position`).all();
    const workflows = db.prepare(`SELECT id, scope_kind, state, prototype_json, confirmed_at,
      confirmation_episode_count, confirmation_task_count, cooldown_until, suppression_reason FROM workflows`).all();
    const dispatches = db.prepare(`SELECT d.id, d.workflow_id, d.state, d.claimed_codex_task_id AS session_id,
      d.claimed_turn_id AS turn_id, d.error_code, d.created_at, d.claimed_at, r.completed_at, r.recommendation_count
      FROM dispatches d LEFT JOIN recommendation_requests r ON r.dispatch_id = d.id ORDER BY d.id`).all();
    return { observations, workflows, dispatches };
  } finally { db.close(); }
}

/** Recommendation table rows from the final answer, in order. */
export function parseRecommendations(text) {
  if (!text) return [];
  const header = /^#{2,4}\s*(可能用得上的\s*Skill|Skills you may find useful)/imu.exec(text);
  if (!header) return [];
  const rows = [];
  for (const line of text.slice(header.index).split(/\r?\n/u)) {
    const match = /^\|\s*\[([^\]]+)\]\(([^)]+)\)/u.exec(line.trim());
    if (match) rows.push({ name: match[1].replace(/（已安装）|\(installed\)/gu, "").trim(), link: match[2].trim() });
  }
  return rows;
}

export function resolveRecommendation(row, pool, inspected) {
  const link = /skills\.sh\/(.+)\/([^/?#]+)\/?$/u.exec(row.link);
  if (link) {
    const id = `${link[1]}@${link[2]}`;
    const entry = pool.entries.find(item => item.id.toLowerCase() === id.toLowerCase());
    if (entry) return entry.id;
  }
  const byId = pool.entries.find(item => item.id.toLowerCase() === row.name.toLowerCase());
  if (byId) return byId.id;
  const named = pool.entries.filter(item => item.name.toLowerCase() === row.name.toLowerCase());
  if (named.length === 1) return named[0].id;
  const inspectedMatch = named.find(item => inspected.includes(item.id));
  return inspectedMatch?.id ?? null;
}

export async function replayPersona(persona, { outDir, workDir, model, effort, sqwishKey, maxTurns, pool, pace = "balanced", regroupBeforeDay = false, log = () => {} }) {
  await mkdir(outDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  const dataDir = path.join(workDir, "data");
  const logDir = path.join(workDir, "logs");
  await mkdir(dataDir, { recursive: true });
  await mkdir(logDir, { recursive: true });
  if (sqwishKey) await configureDecisionModel(dataDir, sqwishKey);
  if (pace !== "balanced") await (await openConfigStore(dataDir, Date.now)).updateConfig(config => ({ ...config, recommendation_pace: pace }));

  const clock = createClock();
  const proxyEnv = process.env.SKILLPING_EVAL_PROXY ?? "http://127.0.0.1:7890";
  const backgroundFile = path.join(outDir, "background.jsonl");
  await writeFile(backgroundFile, "");
  // Background Codex calls the Runtime starts itself (daily regroup): same proxy as the turns, and
  // each call's tokens and wall time are logged for the cost report.
  const backgroundSpawn = (command, args, options) => {
    const child = spawn(command, args, { ...options, env: { ...options?.env, HTTPS_PROXY: proxyEnv, HTTP_PROXY: proxyEnv, NO_PROXY: "localhost,127.0.0.1,::1" } });
    if (command !== "codex" || args[0] !== "exec") return child;
    const startedAt = performance.now(), simulatedAt = clock.now();
    let buffer = "", usage = null;
    child.stdout?.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        try { const event = JSON.parse(line); if (event.type === "turn.completed") usage = event.usage; } catch { /* not JSON */ }
      }
    });
    child.on("close", code => void appendFile(backgroundFile, `${JSON.stringify({ kind: "regroup", simulated_at: simulatedAt,
      model: args.includes("-m") ? args[args.indexOf("-m") + 1] : null, exit: code, wall_ms: Math.round(performance.now() - startedAt), usage })}\n`));
    return child;
  };
  const engine = await createScoutEngine({ now: clock.now, pluginRoot: runtimeRoot, dataDir, spawnProcess: backgroundSpawn });
  let current;
  const toolCalls = [];
  const bridge = await startBridge({
    engine,
    onCall: async call => {
      const text = call.result?.content?.[0]?.text;
      let result; try { result = JSON.parse(text); } catch { result = text; }
      const record = { turn_id: current?.turn_id ?? null, name: call.name, arguments: call.arguments, result,
        ms: Math.round(call.ms), at: performance.now(), simulated_at: clock.now() };
      toolCalls.push(record);
      if (current) current.toolCalls.push(record);
    }
  });
  const codexHome = path.join(workDir, "codex-home");
  await prepareCodexHome(codexHome, { bridgeUrl: bridge.url, model, effort, logDir });
  const binDir = await writeShims(path.join(workDir, "bin"));
  const skillsLog = path.join(logDir, "skills.jsonl");
  const eventsFile = path.join(outDir, "turns.jsonl");
  await writeFile(eventsFile, "");

  const threads = new Map();
  const turns = scheduleTurns(persona).slice(0, maxTurns ?? Infinity);
  const results = [];
  try {
    for (const [index, turn] of turns.entries()) {
      // --regroup-before-day: the day's regroup finishes before its first turn records, as when a
      // real first task of the day outlasts the background call.
      if (regroupBeforeDay && turn.day !== turns[index - 1]?.day) {
        clock.jumpTo(turn.simulatedAt - 60_000);
        await engine.stagePrompt({ session_id: "eval-day-start", turn_id: `day-${turn.day}`, prompt: "查看状态", cwd: workDir, model });
        await waitForBackgroundWork(engine);
      }
      clock.jumpTo(turn.simulatedAt);
      const workspace = path.join(workDir, "workspaces", turn.workspace ? `ws-${persona.persona.id}-${Buffer.from(turn.workspace).toString("hex").slice(0, 16)}` : "no-project");
      await mkdir(workspace, { recursive: true });
      const env = {
        ...process.env,
        CODEX_HOME: codexHome,
        HTTPS_PROXY: proxyEnv, HTTP_PROXY: proxyEnv, NO_PROXY: "localhost,127.0.0.1,::1",
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        SKILLPING_EVAL_POOL: pool.dir,
        SKILLPING_EVAL_SKILLS_LOG: skillsLog,
        SKILLPING_EVAL_TURN: turn.turn_id
      };
      const thread = threads.get(turn.chat_id);
      const common = ["--json", "--skip-git-repo-check", "--dangerously-bypass-hook-trust"];
      const args = thread
        ? ["exec", "resume", ...common, thread, turn.text]
        : ["exec", ...common, "-C", workspace, turn.text];
      current = { turn_id: turn.turn_id, toolCalls: [], items: [], startedAt: performance.now() };
      const events = [];
      let usage = null, finalText = "", threadId = thread;
      const skillsBefore = existsSync(skillsLog) ? (await readFile(skillsLog, "utf8")).length : 0;
      const onEvent = (event, at) => {
        if (event.type === "thread.started") threadId = event.thread_id;
        if (event.type === "turn.completed") usage = event.usage;
        if (event.type === "item.completed") {
          const item = event.item;
          const at_ms = Math.round(at - current.startedAt);
          if (item.type === "agent_message") { finalText = item.text; events.push({ type: "message", at_ms, text: item.text }); }
          else if (item.type === "mcp_tool_call") events.push({ type: "mcp", at_ms, server: item.server, tool: item.tool, status: item.status, error: item.error?.message ?? null });
          else if (item.type === "command_execution") events.push({ type: "command", at_ms, command: item.command, exit_code: item.exit_code, output: String(item.aggregated_output ?? "").slice(0, 600) });
          else if (item.type === "error") { if (!/bypass-hook-trust/u.test(item.message)) events.push({ type: "error", at_ms, message: item.message }); }
          else events.push({ type: item.type, at_ms });
        }
      };
      let exit = await runCodex({ args, cwd: workspace, env, onEvent });
      // A turn that failed before the model did anything (network timeout at Codex startup) is a
      // harness failure, not a SkillPing result: retry it once.
      for (let retry = 1; retry <= 3 && exit.code !== 0 && !finalText && current.toolCalls.every(call => call.name === "stage_prompt"); retry++) {
        events.push({ type: "harness_retry", at_ms: Math.round(performance.now() - current.startedAt), stderr: exit.stderr.slice(-300) });
        current.toolCalls.length = 0;
        await new Promise(resolve => setTimeout(resolve, 30_000 * retry));
        exit = await runCodex({ args: threadId && !thread ? ["exec", "resume", ...common, threadId, turn.text] : args, cwd: workspace, env, onEvent });
      }
      if (threadId) threads.set(turn.chat_id, threadId);
      const skillsText = existsSync(skillsLog) ? (await readFile(skillsLog, "utf8")).slice(skillsBefore) : "";
      const skillCalls = skillsText.split("\n").filter(Boolean).map(line => JSON.parse(line));
      const inspected = [...new Set(skillCalls.filter(call => call.command === "use" && call.resolved).map(call => call.resolved))];
      const recommendedRows = parseRecommendations(finalText);
      const record = {
        turn_id: turn.turn_id, chat_id: turn.chat_id, day: turn.day, simulated_at: turn.simulatedAt, label: turn.label,
        session_id: threadId ?? null,
        codex_exit: exit.code, codex_stderr: exit.code === 0 ? undefined : exit.stderr,
        wall_ms: Math.round(performance.now() - current.startedAt),
        usage, events, tool_calls: current.toolCalls.map(({ at, ...rest }) => ({ ...rest, at_ms: Math.round(at - current.startedAt) })),
        skill_calls: skillCalls,
        inspected_skills: inspected,
        recommended: recommendedRows.map(row => ({ ...row, id: resolveRecommendation(row, pool, inspected) })),
        final_text: finalText
      };
      results.push(record);
      await appendFile(eventsFile, `${JSON.stringify(record)}\n`);
      log(`${persona.persona.id} ${index + 1}/${turns.length} ${turn.turn_id} ${turn.label.kind} ` +
        `${current.toolCalls.map(call => call.name === "observe_turn" ? `${call.arguments.phase}:${call.result?.status ?? "?"}` : call.name).join(",")} ` +
        `${record.recommended.length ? `REC[${record.recommended.map(row => row.id ?? row.name).join(";")}]` : ""} ${record.wall_ms}ms exit=${exit.code}`);
    }
    // The next morning: the first prompt of a new day starts the daily regroup of the last day's records.
    clock.jumpTo(turns.at(-1).simulatedAt + DAY_MS);
    await engine.stagePrompt({ session_id: "eval-next-morning", turn_id: "eval-next-morning", prompt: "查看状态", cwd: workDir, model });
    await waitForBackgroundWork(engine);
  } finally {
    current = undefined;
    await waitForBackgroundWork(engine).catch(() => {});
    await bridge.close();
  }
  // Let the engine release its SQLite handle before reading.
  await new Promise(resolve => setTimeout(resolve, 200));
  const database = readDatabase(dataDir);
  await writeFile(path.join(outDir, "database.json"), JSON.stringify(database, null, 1));
  const background = (await readFile(backgroundFile, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { turns: results, database, background };
}
