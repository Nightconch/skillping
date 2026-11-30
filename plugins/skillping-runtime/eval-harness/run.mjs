#!/usr/bin/env node
// SkillPing end-to-end evaluation: replay personas through the real Runtime and score them.
//
//   node eval-harness/run.mjs --eval <eval dir> --out <results dir>
//        [--personas P01,P02] [--runs N] [--concurrency K] [--sqwish] [--max-turns N]
//        [--first-run K] [--model M] [--effort E] [--score-only] [--pace eager|balanced|cautious] [--persona-file F]
//
// Build the Runtime first (`npm run build`). Results: <out>/run-<k>/<persona>.json,
// <out>/overall.json and raw replay logs under <out>/raw/.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadPool } from "./pool.mjs";
import { replayPersona } from "./replay.mjs";
import { scorePersona, aggregate } from "./score.mjs";
import { HEAVY_USERS, mergePersonas, resolveSources } from "./grouping/heavy.mjs";

const { values: options } = parseArgs({ options: {
  eval: { type: "string", default: process.env.SKILLPING_EVAL_DIR },
  out: { type: "string" },
  work: { type: "string" },
  personas: { type: "string" },
  runs: { type: "string", default: "1" },
  "first-run": { type: "string", default: "1" },
  concurrency: { type: "string", default: "6" },
  "max-turns": { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  sqwish: { type: "boolean", default: false },
  pace: { type: "string", default: "balanced" },
  "persona-file": { type: "string" },
  heavy: { type: "boolean", default: false },
  "regroup-before-day": { type: "boolean", default: false },
  "score-only": { type: "boolean", default: false }
} });
if (!options.out) throw new Error("--out is required");
if (!options.eval) throw new Error("--eval <evaluation set dir> (or SKILLPING_EVAL_DIR) is required");

async function codexDefaults() {
  const home = process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? "", ".codex");
  const text = await readFile(path.join(home, "config.toml"), "utf8").catch(() => "");
  return {
    model: /^model\s*=\s*"([^"]+)"/mu.exec(text)?.[1] ?? "gpt-6.2-astra",
    effort: /^model_reasoning_effort\s*=\s*"([^"]+)"/mu.exec(text)?.[1] ?? "medium"
  };
}

async function loadPersonas(evalDir, filter) {
  const personas = [];
  for (const half of ["astra", "neon"]) {
    const dir = path.join(evalDir, half, "personas");
    if (!existsSync(dir)) continue;
    for (const file of (await readdir(dir)).filter(name => name.endsWith(".json")).sort()) {
      const persona = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      if (!filter || filter.includes(persona.persona.id)) personas.push(persona);
    }
  }
  return personas;
}

async function pool(limit, tasks) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) { const index = next++; results[index] = await tasks[index](); }
  }));
  return results;
}

const evalDir = path.resolve(options.eval);
const outDir = path.resolve(options.out);
const workRoot = path.resolve(options.work ?? path.join(evalDir, ".harness-tmp", path.basename(outDir)));
const filter = options.personas?.split(",").map(id => id.trim());
// --heavy replays the merged heavy users (4 personas' streams as one person, see grouping/heavy.mjs).
const personas = options["persona-file"]
  ? [JSON.parse(await readFile(options["persona-file"], "utf8"))]
  : options.heavy
    ? await loadPersonas(evalDir).then(all => Object.entries(HEAVY_USERS).map(([id, sources]) =>
        mergePersonas(id, resolveSources(sources, new Map(all.map(p => [p.persona.id, p]))))).filter(p => !filter || filter.includes(p.persona.id)))
    : await loadPersonas(evalDir, filter);
const skillPool = { ...loadPool(path.join(evalDir, "skill-pool")), dir: path.join(evalDir, "skill-pool") };
const defaults = await codexDefaults();
const model = options.model ?? defaults.model, effort = options.effort ?? defaults.effort;
const runs = Number(options.runs);
const sqwishKey = options.sqwish ? process.env.SKILLPING_SQWISH_API_KEY?.trim() : undefined;
if (options.sqwish && !sqwishKey) throw new Error("--sqwish needs SKILLPING_SQWISH_API_KEY in the environment");
await mkdir(outDir, { recursive: true });
const progress = path.join(outDir, "progress.log");
const log = line => { const stamped = `${new Date().toISOString()} ${line}`; console.log(stamped); return writeFile(progress, `${stamped}\n`, { flag: "a" }); };

const settings = { model, effort, pace: options.pace, sqwish: Boolean(sqwishKey), runs, regroup_before_day: options["regroup-before-day"], personas: personas.map(p => p.persona.id),
  max_turns: options["max-turns"] ? Number(options["max-turns"]) : null, started_at: new Date().toISOString() };
const tasks = [];
const firstRun = Number(options["first-run"]);
for (let run = firstRun; run < firstRun + runs; run++) for (const persona of personas) tasks.push(async () => {
  const id = persona.persona.id;
  const rawDir = path.join(outDir, "raw", `run-${run}`, id);
  let replay;
  if (options["score-only"]) {
    const turns = (await readFile(path.join(rawDir, "turns.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    const backgroundFile = path.join(rawDir, "background.jsonl");
    const background = existsSync(backgroundFile) ? (await readFile(backgroundFile, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    replay = { turns, database: JSON.parse(await readFile(path.join(rawDir, "database.json"), "utf8")), background };
  } else {
    const startedAt = Date.now();
    await log(`start ${id} run ${run}`);
    replay = await replayPersona(persona, { outDir: rawDir, workDir: path.join(workRoot, `run-${run}`, id), model, effort,
      sqwishKey, maxTurns: settings.max_turns ?? undefined, pool: skillPool, pace: options.pace,
      regroupBeforeDay: options["regroup-before-day"], log });
    await log(`done ${id} run ${run} in ${Math.round((Date.now() - startedAt) / 60000)} min`);
  }
  const score = scorePersona(persona, replay, { pace: options.pace });
  await mkdir(path.join(outDir, `run-${run}`), { recursive: true });
  await writeFile(path.join(outDir, `run-${run}`, `${id}.json`), JSON.stringify({ persona: id, run, settings, ...score }, null, 2));
  return { run, persona: id, score };
});
await pool(Number(options.concurrency), tasks);
// Aggregate every persona run present in the results directory, including earlier invocations.
const scored = [];
for (const runDir of (await readdir(outDir)).filter(name => /^run-\d+$/u.test(name)).sort()) {
  for (const file of (await readdir(path.join(outDir, runDir))).filter(name => name.endsWith(".json")).sort()) {
    const saved = JSON.parse(await readFile(path.join(outDir, runDir, file), "utf8"));
    scored.push({ run: saved.run, persona: saved.persona, score: saved });
  }
}
const overall = aggregate(scored, { ...settings, invocations_merged: true });
await writeFile(path.join(outDir, "overall.json"), JSON.stringify(overall, null, 2));
await log(`finished: ${scored.length} persona runs`);
