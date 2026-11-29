#!/usr/bin/env node
// Collects every scored persona run under a bake-off results dir (including s0 from control.mjs),
// aggregates each strategy/intake/run, measures run-to-run spread, and writes comparison.json plus
// failures.json (split groups, wrong merges, intake errors, late or missed triggers) per strategy.
//
//   node eval-harness/grouping/summarize.mjs --results <bake-off results dir>
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { aggregateRun } from "./gscore.mjs";

const { values: options } = parseArgs({ options: { results: { type: "string" } } });
const root = path.resolve(options.results);
const runs = {};
for (const strategy of (await readdir(root)).filter(name => /^s\d/u.test(name))) {
  for (const intake of (await readdir(path.join(root, strategy), { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name)) {
    for (const run of await readdir(path.join(root, strategy, intake))) {
      const dir = path.join(root, strategy, intake, run);
      const personas = [];
      for (const file of (await readdir(dir)).filter(f => f.endsWith(".json")).sort()) personas.push(JSON.parse(await readFile(path.join(dir, file), "utf8")));
      runs[`${strategy}|${intake}|${run}`] = personas;
    }
  }
}

const round = v => v === null || v === undefined ? null : Math.round(v * 1000) / 1000;
const comparison = {};
for (const [key, personas] of Object.entries(runs)) comparison[key] = { personas: personas.map(p => p.persona), ...aggregateRun(personas.map(p => p.score)) };

// Spread: per persona B-cubed F1 and pairwise recall across runs of the same strategy and intake.
const spread = {};
for (const key of Object.keys(runs)) {
  const [strategy, intake] = key.split("|");
  const id = `${strategy}|${intake}`;
  if (spread[id]) continue;
  const same = Object.entries(runs).filter(([k]) => k.startsWith(`${id}|`));
  if (same.length < 2) continue;
  const perPersona = {};
  for (const [k, personas] of same) for (const p of personas) (perPersona[p.persona] ??= {})[k.split("|")[2]] = {
    bcubed_f1: p.score.grouping.all.among_recorded.bcubed_f1, pairwise_recall: p.score.grouping.all.among_recorded.pairwise_recall,
    on_time: p.score.timing.groups.filter(g => g.status === "on_time").length, shown: p.score.timing.groups.filter(g => ["on_time", "early", "late"].includes(g.status) && g.threshold_turn).length
  };
  const ranges = Object.values(perPersona).map(byRun => { const values = Object.values(byRun).map(v => v.bcubed_f1).filter(v => v !== null); return values.length > 1 ? Math.max(...values) - Math.min(...values) : null; }).filter(v => v !== null);
  spread[id] = {
    runs: same.map(([k]) => k.split("|")[2]),
    mean_bcubed_f1_range_per_persona: round(ranges.reduce((a, b) => a + b, 0) / (ranges.length || 1)),
    max_bcubed_f1_range_per_persona: round(Math.max(0, ...ranges)),
    per_persona: perPersona
  };
}

// Failure examples for every strategy run.
const failures = {};
for (const [key, personas] of Object.entries(runs)) {
  const rows = { split_groups: [], wrong_merges: [], intake_missed: [], intake_wrong: [], timing_problems: [] };
  for (const p of personas) {
    const byId = new Map(p.records.map(r => [r.id, r]));
    for (const split of p.score.grouping.all.splits) {
      const pieces = Object.entries(split.pieces);
      if (pieces.length > 1) rows.split_groups.push({ persona: p.persona, group_id: split.group_id, kind: split.kind, recorded: split.recorded, pieces: split.pieces });
    }
    const final = p.steps.at(-1)?.primary ?? p.steps.at(-1)?.groups ?? {};
    for (const [groupKey, members] of Object.entries(final)) {
      const labels = members.map(id => byId.get(id)).map(r => r.label.kind === "one_off" ? `one_off:${r.turn_id}` : r.label.group_id ?? `${r.label.kind}:${r.turn_id}`);
      const distinct = [...new Set(labels.filter(l => !/^(continuation|retry|format_edit|chitchat|control|sensitive):/u.test(l)))];
      if (distinct.length > 1) rows.wrong_merges.push({ persona: p.persona, key: groupKey, labels: Object.fromEntries(distinct.map(l => [l, labels.filter(x => x === l).length])),
        summaries: members.slice(0, 6).map(id => `${byId.get(id).turn_id} [${labels[members.indexOf(id)]}] ${byId.get(id).summary}`) });
    }
    rows.intake_missed.push(...p.score.intake.missed_new_work.map(t => ({ persona: p.persona, turn_id: t })));
    rows.intake_wrong.push(...p.score.intake.wrongly_recorded.map(t => ({ persona: p.persona, turn: t })));
    for (const g of p.score.timing.groups.filter(g => g.threshold_turn && g.kind !== "near_miss" && g.status !== "on_time")) rows.timing_problems.push({ persona: p.persona, ...g });
  }
  failures[key] = rows;
}

await writeFile(path.join(root, "comparison.json"), JSON.stringify({ comparison, spread }, null, 2));
await writeFile(path.join(root, "failures.json"), JSON.stringify(failures, null, 1));

const line = (key, c) => {
  const g = c.grouping, t = c.timing, cost = c.cost;
  const calls = (cost.strategy.calls_per_100 ?? 0), recorder = cost.recorder.calls_per_100 ?? 0;
  return `| ${key} | ${c.intake.new_work_recorded_rate} / ${c.intake.follow_up_wrongly_recorded_rate} | ${g.pairwise_precision} | ${g.pairwise_recall} | ${g.bcubed_f1} | ${g.anchored_bcubed_f1} | ${g.predicted_groups_2plus}/${g.true_groups} | ${g.pending_share} | ${t.on_time}/${t.shown_by_end}/${t.due_groups} | ${t.spurious_shows} | ${t.counted_skill_is_anchor}/${t.anchored_due} | ${recorder} + ${calls} | ${Math.round(cost.strategy_turn.wall_seconds_per_100)}s + ${Math.round(cost.strategy_periodic.wall_seconds_per_100)}s |`;
};
console.log("| run | intake rec/wrong | P | R | B3 F1 | anchored F1 | groups 2+/true | pending | on-time/shown/due | spurious | skill=anchor | calls/100 (rec + strat) | strat wall/100 (turn + periodic) |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const key of Object.keys(comparison).sort()) console.log(line(key, comparison[key]));
console.log("\nspread", JSON.stringify(Object.fromEntries(Object.entries(spread).map(([k, v]) => [k, { runs: v.runs, mean: v.mean_bcubed_f1_range_per_persona, max: v.max_bcubed_f1_range_per_persona }]))));
if (!existsSync(path.join(root, "s0"))) console.log("(no s0 control scored yet)");
