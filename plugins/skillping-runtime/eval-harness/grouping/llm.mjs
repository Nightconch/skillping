// One model call through `codex exec` (isolated CODEX_HOME, no tools wanted), with a disk cache
// so an interrupted bake-off resumes without paying twice, and a log of tokens and wall time.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const CALL_TIMEOUT_MS = 8 * 60 * 1000;
// The first bake-off cached answers by run tag and prompt only; that model keeps those keys, every
// other model gets its own cache namespace so one persona run never mixes models.
const LEGACY_CACHE_MODEL = "gpt-6.2-astra";

const SYSTEM = [
  "You are a component inside an offline evaluation. Do not run commands, read files or use tools.",
  "Answer with exactly one JSON object and nothing else: no prose, no code fences."
].join(" ");

export async function createModel({ workDir, model, effort, concurrency }) {
  const home = path.join(workDir, "codex-home");
  const cwd = path.join(workDir, "empty");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(path.join(workDir, "cache"), { recursive: true });
  const authHome = process.env.SKILLPING_EVAL_CODEX_AUTH_HOME ?? process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? "", ".codex");
  await copyFile(path.join(authHome, "auth.json"), path.join(home, "auth.json"));
  await writeFile(path.join(home, "config.toml"), [
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    `approval_policy = "never"`,
    `sandbox_mode = "read-only"`,
    `web_search = "disabled"`,
    `developer_instructions = ${JSON.stringify(SYSTEM)}`,
    "check_for_update_on_startup = false",
    // Startup syncs that only add wall time to a tool-free call.
    "[analytics]", "enabled = false",
    "[features]", "plugins = false", "apps = false",
    ""
  ].join("\n"));
  const proxy = process.env.SKILLPING_EVAL_PROXY ?? "http://127.0.0.1:7890";
  const env = { ...process.env, CODEX_HOME: home, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: "localhost,127.0.0.1,::1" };

  let active = 0;
  const waiting = [];
  const acquire = () => new Promise(resolve => { if (active < concurrency) { active++; resolve(); } else waiting.push(resolve); });
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

  function exec(prompt) {
    return new Promise(resolve => {
      const child = spawn("codex", ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "-"], { cwd, env, windowsHide: true });
      child.stdin.end(prompt);
      let buffer = "", stderr = "", text = "", usage = null;
      const timer = setTimeout(() => child.kill(), CALL_TIMEOUT_MS);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          try {
            const event = JSON.parse(line);
            if (event.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text;
            if (event.type === "turn.completed") usage = event.usage;
          } catch { /* non-JSON noise */ }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
      child.on("exit", code => { clearTimeout(timer); resolve({ code, text, usage, stderr }); });
    });
  }

  /**
   * kind: call class for cost reporting; tag: run identity (cache namespace); phase: "turn" | "periodic".
   * Returns { value, meta } where meta has tokens and wall time (zero-cost cache hits keep the original meta).
   */
  /** sharedCache: reuse an answer cached under the legacy keys (finished recorder passes). */
  async function call({ tag, kind, phase, prompt, validate, sanitize, log, sharedCache = false }) {
    const namespace = sharedCache || model === LEGACY_CACHE_MODEL ? "" : `${model}\0`;
    const key = createHash("sha256").update(`${namespace}${tag}\0${prompt}`).digest("hex").slice(0, 32);
    const file = path.join(workDir, "cache", `${key}.json`);
    if (existsSync(file)) {
      const saved = JSON.parse(await readFile(file, "utf8"));
      await log?.({ ...saved.meta, kind, phase, cached_replay: true });
      return { value: saved.value, meta: saved.meta };
    }
    let lastError = null, lastValue, invalidAnswers = 0;
    // Network failures retry up to 8 times; an answer that fails validation is re-asked 3 times,
    // then sanitize (when given) repairs the last one instead of failing the run.
    for (let attempt = 1; attempt <= 8 && invalidAnswers < 4; attempt++) {
      await acquire();
      const started = performance.now();
      let result;
      try { result = await exec(attempt === 1 ? prompt : `${prompt}\n\nYour previous answer could not be used (${lastError}). Reply with the JSON object only.`); }
      finally { release(); }
      const wall_ms = Math.round(performance.now() - started);
      let value;
      try {
        value = parseJson(result.text);
        const problem = validate ? validate(value) : null;
        if (problem) { invalidAnswers++; lastValue = value; throw new Error(problem); }
      } catch (error) {
        lastError = result.code !== 0 ? `exit ${result.code}: ${result.stderr.slice(-300)}` : String(error.message).slice(0, 200);
        await log?.({ kind, phase, failed_attempt: attempt, error: lastError, wall_ms, usage: result.usage });
        if (result.code !== 0) await new Promise(resolve => setTimeout(resolve, 10000 * attempt));
        if (invalidAnswers >= 4 && sanitize) { value = sanitize(lastValue); } else continue;
      }
      const meta = {
        kind, phase, model, wall_ms, attempts: attempt, sanitized: invalidAnswers >= 4 || undefined, prompt_chars: prompt.length,
        input_tokens: result.usage?.input_tokens ?? 0, cached_input_tokens: result.usage?.cached_input_tokens ?? 0,
        output_tokens: result.usage?.output_tokens ?? 0, reasoning_output_tokens: result.usage?.reasoning_output_tokens ?? 0
      };
      await writeFile(file, JSON.stringify({ tag, kind, prompt, value, meta }));
      await log?.(meta);
      return { value, meta };
    }
    throw new Error(`model call ${kind} failed: ${lastError}`);
  }
  return { call };
}

export function parseJson(text) {
  const trimmed = String(text ?? "").trim().replace(/^```(?:json)?\s*/u, "").replace(/```$/u, "").trim();
  try { return JSON.parse(trimmed); } catch { /* fall through */ }
  const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  throw new Error("no JSON object in answer");
}

export async function appendJsonl(file, row) { await appendFile(file, `${JSON.stringify(row)}\n`); }
