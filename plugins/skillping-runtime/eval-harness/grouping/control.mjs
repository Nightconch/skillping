#!/usr/bin/env node
// Strategy 0 (control): scores a replay of the shipped Runtime (eval-harness/run.mjs output) with
// the grouping scorer, so the control and the candidates share one set of metrics.
//
//   node eval-harness/grouping/control.mjs --replay <run.mjs results dir> --out <bake-off results dir>
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { scheduleTurns, meetsThreshold } from "./common.mjs";
import { scoreRun, aggregateRun } from "./gscore.mjs";

const { values: options } = parseArgs({ options: {
  eval: { type: "string", default: process.env.SKILLPING_EVAL_DIR },
  replay: { type: "string" }, out: { type: "string" }, run: { type: "string", default: "1" }
} });

/** Rebuilds a simulator-shaped result from the Runtime's per-turn outcomes. */
function resultFromReplay(persona, saved) {
  const turns = scheduleTurns(persona);
  const outcome = new Map(saved.outcomes.map(o => [o.turn_id, o]));
  const records = [], steps = [], groups = new Map(), shownKeys = new Set();
  for (const turn of turns) {
    const o = outcome.get(turn.turn_id);
    if (!o?.recorded) continue;
    const record = { id: `R${records.length + 1}`, turn_id: turn.turn_id, chat_id: turn.chat_id, day: turn.day, order: turn.order, label: turn.label };
    records.push(record);
    const key = o.workflow_id !== null ? `W${o.workflow_id}` : null;
    if (key) { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(record.id); }
    const byId = new Map(records.map(r => [r.id, r]));
    const due = [...groups].filter(([, m]) => meetsThreshold(m.map(id => byId.get(id)), turn.day)).map(([k]) => k);
    // A real recommendation shown in this turn, attributed to the Workflow it was dispatched for.
    let shown = null;
    const shownKey = o.shown ? `W${o.dispatch?.workflow_id ?? o.workflow_id}` : null;
    if (shownKey && groups.has(shownKey) && !shownKeys.has(shownKey)) { shownKeys.add(shownKey); shown = { key: shownKey, members: [...groups.get(shownKey)], skill_id: null }; }
    steps.push({ via: "in_turn", turn_id: turn.turn_id, order: turn.order, day: turn.day, record_id: record.id, keys: key ? [key] : [], due, shown, groups: Object.fromEntries([...groups].map(([k, m]) => [k, [...m]])) });
  }
  return { turns, result: { records, steps, calls: [], final: steps.at(-1) ?? { groups: {} } } };
}

{
  if (!options.eval) throw new Error("--eval <evaluation set dir> (or SKILLPING_EVAL_DIR) is required");
  const evalDir = path.resolve(options.eval);
  const personas = new Map();
  for (const half of ["astra", "neon"]) for (const file of (await readdir(path.join(evalDir, half, "personas"))).filter(f => f.endsWith(".json"))) {
    const persona = JSON.parse(await readFile(path.join(evalDir, half, "personas", file), "utf8"));
    personas.set(persona.persona.id, persona);
  }
  const runDir = path.join(path.resolve(options.replay), `run-${options.run}`);
  const scores = [];
  for (const file of (await readdir(runDir)).filter(f => f.endsWith(".json")).sort()) {
    const saved = JSON.parse(await readFile(path.join(runDir, file), "utf8"));
    const persona = personas.get(saved.persona);
    const { turns, result } = resultFromReplay(persona, saved);
    const score = scoreRun({ persona, turns, result });
    score.runtime_cost = saved.cost;
    score.runtime_timing = saved.timing_and_recommendation.groups.map(g => ({ group_id: g.group_id, timing: g.timing }));
    const out = path.join(path.resolve(options.out), "s0", "runtime", `r${options.run}`, `${saved.persona}.json`);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify({ strategy: "s0", intake: "runtime", run: `r${options.run}`, persona: saved.persona, score, steps: result.steps, records: result.records }, null, 1));
    scores.push(score);
  }
  const overall = aggregateRun(scores);
  await writeFile(path.join(path.resolve(options.out), "s0", `overall-r${options.run}.json`), JSON.stringify(overall, null, 2));
  console.log(JSON.stringify(overall.grouping), JSON.stringify(overall.timing));
}
