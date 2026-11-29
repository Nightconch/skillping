#!/usr/bin/env node
// Offline bake-off of grouping strategies on the evaluation set.
//
//   node eval-harness/grouping/run-grouping.mjs --out <dir>
//        [--personas P01,P06] [--strategies s1,s1kw,s2,s2kw,s3,s4] [--intakes gold,model]
//        [--runs r1,r2,shuf] [--concurrency 20] [--model M] [--effort E] [--max-turns N] [--heavy]
//
// --heavy replaces the personas with the merged heavy users of heavy.mjs (H1-H3).
// Strategies s3w7 and s3w7c regroup a 7-day window (s3w7c also shows cards of groups without a
// record in that window); records the regroup leaves out keep their group. The *plain variants
// drop such records, as the first 7-day runs did.
//
// Per turn the recorder (one model call) writes a summary, keywords and an intake decision; it is
// shared by all strategies of the same run (r1, r2; the shuffled run reuses r1 because the recorder
// only sees its own chat). Results: <out>/<strategy>/<intake>/<run>/<persona>.json and
// <out>/overall.json. Model answers are cached under --work, so a rerun resumes.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadPool } from "../pool.mjs";
import { createModel, appendJsonl } from "./llm.mjs";
import { scheduleTurns } from "./common.mjs";
import { recordPersona } from "./recorder.mjs";
import { simulate } from "./sim.mjs";
import { fullList, shortlist, dailyRegroup, skillUse } from "./strategies.mjs";
import { scoreRun, aggregateRun } from "./gscore.mjs";
import { HEAVY_USERS, mergePersonas } from "./heavy.mjs";

const { values: options } = parseArgs({ options: {
  eval: { type: "string", default: "../skillping-eval" },
  out: { type: "string" },
  work: { type: "string" },
  personas: { type: "string" },
  strategies: { type: "string", default: "s1,s1kw,s2,s2kw,s3,s4" },
  intakes: { type: "string", default: "gold,model" },
  runs: { type: "string", default: "r1,r2,shuf" },
  concurrency: { type: "string", default: "20" },
  model: { type: "string", default: "gpt-6.1-terra" },
  effort: { type: "string", default: "medium" },
  "max-turns": { type: "string" },
  heavy: { type: "boolean", default: false }
} });
if (!options.out) throw new Error("--out is required");

const SHUFFLE_SEED = 20261129;
const evalDir = path.resolve(options.eval);
const outDir = path.resolve(options.out);
const workDir = path.resolve(options.work ?? path.join(outDir, ".work"));
const poolDir = path.join(evalDir, "skill-pool");
const pool = loadPool(poolDir);
const filter = options.personas?.split(",");
const loaded = [];
for (const half of ["astra", "neon"]) {
  const dir = path.join(evalDir, half, "personas");
  for (const file of (await readdir(dir)).filter(name => name.endsWith(".json")).sort()) loaded.push(JSON.parse(await readFile(path.join(dir, file), "utf8")));
}
const byPersonaId = new Map(loaded.map(p => [p.persona.id, p]));
const personas = (options.heavy
  ? Object.entries(HEAVY_USERS).map(([id, sources]) => mergePersonas(id, sources.map(source => byPersonaId.get(source))))
  : loaded).filter(persona => !filter || filter.includes(persona.persona.id));
const FACTORIES = {
  s1: () => fullList({ keywords: false }), s1kw: () => fullList({ keywords: true }),
  s2: () => shortlist({ keywords: false }), s2kw: () => shortlist({ keywords: true }),
  s3: () => dailyRegroup(), s3w7: () => dailyRegroup({ windowDays: 7, keepUngrouped: true }), s3w7c: () => dailyRegroup({ windowDays: 7, cards: true, keepUngrouped: true }),
  s3w7plain: () => dailyRegroup({ windowDays: 7 }), s3w7cplain: () => dailyRegroup({ windowDays: 7, cards: true }), s4: () => skillUse({ pool, poolDir })
};
const strategies = options.strategies.split(","), intakes = options.intakes.split(","), runs = options.runs.split(",");
await mkdir(outDir, { recursive: true });
const model = await createModel({ workDir, model: options.model, effort: options.effort, concurrency: Number(options.concurrency) });
const callLog = path.join(outDir, "calls.jsonl");
const progress = path.join(outDir, "progress.log");
const say = async line => { const stamped = `${new Date().toISOString()} ${line}`; console.log(stamped); await appendJsonl(progress, stamped); };
const maxTurns = options["max-turns"] ? Number(options["max-turns"]) : Infinity;
const turnsFor = (persona, run) => scheduleTurns(persona, { shuffleSeed: run === "shuf" ? SHUFFLE_SEED : null }).slice(0, maxTurns);

// Recorder passes, one per independent run.
const recorderRuns = [...new Set(runs.map(run => run === "shuf" ? "r1" : run))];
const recorders = new Map();
await Promise.all(recorderRuns.flatMap(run => personas.map(async persona => {
  const calls = [];
  const log = meta => { if (!meta.cached_replay && !meta.failed_attempt) calls.push(meta); return appendJsonl(callLog, { tag: `rec-${run}`, persona: persona.persona.id, ...meta }); };
  const result = await recordPersona({ persona, turns: turnsFor(persona, run), model, tag: `rec-${run}`, log });
  recorders.set(`${run}\0${persona.persona.id}`, result);
  await mkdir(path.join(outDir, "recorder", run), { recursive: true });
  await writeFile(path.join(outDir, "recorder", run, `${persona.persona.id}.json`), JSON.stringify(Object.fromEntries(result), null, 1));
  await say(`recorder ${run} ${persona.persona.id} done`);
})));

const jobs = [];
for (const strategy of strategies) for (const intake of intakes) for (const run of runs) for (const persona of personas) jobs.push({ strategy, intake, run, persona });
const finished = [];
await Promise.all(jobs.map(async ({ strategy, intake, run, persona }) => {
  const id = persona.persona.id;
  const file = path.join(outDir, strategy, intake, run, `${id}.json`);
  if (existsSync(file)) { finished.push({ strategy, intake, run, id, score: JSON.parse(await readFile(file, "utf8")).score }); return; }
  const tag = `${strategy}-${intake}-${run}`;
  const recorder = recorders.get(`${run === "shuf" ? "r1" : run}\0${id}`);
  const turns = turnsFor(persona, run);
  const started = Date.now();
  try {
    const result = await simulate({ persona, turns, recorder, strategy: FACTORIES[strategy](), intake, model, tag,
      log: meta => appendJsonl(callLog, { tag, persona: id, ...meta }) });
    const recorderCalls = turns.map(t => recorder.get(t.turn_id).meta);
    const score = scoreRun({ persona, turns, result, recorderCalls });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ strategy, intake, run, persona: id, model: options.model, score, steps: result.steps, records: result.records }, null, 1));
    finished.push({ strategy, intake, run, id, score });
    await say(`${tag} ${id} done in ${Math.round((Date.now() - started) / 1000)}s, ${result.calls.length} calls, F1 ${score.grouping.all.among_recorded.bcubed_f1}`);
  } catch (error) {
    await say(`${tag} ${id} FAILED: ${error.message}`);
  }
}));

const overall = {};
for (const strategy of strategies) for (const intake of intakes) for (const run of runs) {
  const scores = finished.filter(f => f.strategy === strategy && f.intake === intake && f.run === run).map(f => f.score);
  if (scores.length) (overall[strategy] ??= {})[`${intake}/${run}`] = aggregateRun(scores);
}
await writeFile(path.join(outDir, "overall.json"), JSON.stringify({ settings: { model: options.model, effort: options.effort, personas: personas.map(p => p.persona.id), strategies, intakes, runs, shuffle_seed: SHUFFLE_SEED }, overall }, null, 2));
await say(`finished ${finished.length}/${jobs.length} persona runs`);
