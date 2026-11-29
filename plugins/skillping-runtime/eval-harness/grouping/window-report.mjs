#!/usr/bin/env node
// Follow-up analysis for the regroup-window question: accuracy per strategy, cost per 100 turns and
// per user per day, periodic-call size against records in the window, and whether labeled groups
// with a gap longer than 7 days between occurrences get split.
//
//   node eval-harness/grouping/window-report.mjs --results <dir> [--results <dir> ...] --out <file.json>
//
// Net tokens subtract Codex's fixed per-call overhead (FIXED_INPUT_TOKENS per model, measured with
// a trivial prompt under the bake-off's codex-home config), so they approximate what the strategy's
// own prompt costs when it rides on an existing session. Persona files without a model field were
// produced by gpt-6.2-astra.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { aggregateRun } from "./gscore.mjs";

export const FIXED_INPUT_TOKENS = { "gpt-6.2-astra": 16290, "gpt-6.1-terra": 15211 };
const fixedOf = model => FIXED_INPUT_TOKENS[model ?? "gpt-6.2-astra"];
const { values: options } = parseArgs({ options: { results: { type: "string", multiple: true }, out: { type: "string" } } });
const round = (v, d = 3) => v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10 ** d) / 10 ** d;
const median = values => { const s = [...values].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };

const report = {};
for (const root of options.results.map(dir => path.resolve(dir))) {
  const set = path.basename(root);
  const calls = (await readFile(path.join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(row => !row.failed_attempt);
  const entry = report[set] = { runs: {}, regroup_size: {}, gaps: {} };
  for (const strategy of (await readdir(root)).filter(name => /^s\d/u.test(name))) {
    for (const intake of await readdir(path.join(root, strategy))) for (const run of await readdir(path.join(root, strategy, intake))) {
      const dir = path.join(root, strategy, intake, run);
      const personas = [];
      for (const file of (await readdir(dir)).filter(f => f.endsWith(".json"))) personas.push(JSON.parse(await readFile(path.join(dir, file), "utf8")));
      const agg = aggregateRun(personas.map(p => p.score));
      // Cost from the per-persona call lists (cached answers keep their original usage).
      const turns = personas.reduce((a, p) => a + p.score.turns, 0);
      const userDays = personas.length * 30;
      const strat = { calls: 0, input: 0, net: 0, output: 0, turnCalls: 0, periodicCalls: 0, turnNet: 0, periodicNet: 0 };
      const rec = { calls: 0, net: 0, output: 0 };
      const models = {};
      for (const p of personas) {
        const c = p.score.cost.strategy, fixed = fixedOf(p.model);
        models[p.model ?? "gpt-6.2-astra"] = (models[p.model ?? "gpt-6.2-astra"] ?? 0) + 1;
        strat.calls += c.calls; strat.input += c.input_tokens; strat.output += c.output_tokens; strat.net += c.input_tokens - c.calls * fixed;
        strat.turnCalls += c.by_phase.turn?.calls ?? 0; strat.periodicCalls += c.by_phase.periodic?.calls ?? 0;
        strat.turnNet += (c.by_phase.turn?.input_tokens ?? 0) - (c.by_phase.turn?.calls ?? 0) * fixed;
        strat.periodicNet += (c.by_phase.periodic?.input_tokens ?? 0) - (c.by_phase.periodic?.calls ?? 0) * fixed;
        // Recorder passes were all produced by gpt-6.2-astra and reused.
        rec.calls += p.score.cost.recorder.calls; rec.output += p.score.cost.recorder.output_tokens;
        rec.net += p.score.cost.recorder.input_tokens - p.score.cost.recorder.calls * FIXED_INPUT_TOKENS["gpt-6.2-astra"];
      }
      entry.runs[`${strategy}|${intake}|${run}`] = {
        personas: personas.length, turns, models,
        grouping: agg.grouping, timing: agg.timing, intake: agg.intake,
        cost: {
          per_100_turns: {
            strategy_calls: round(strat.calls * 100 / turns, 1), turn_calls: round(strat.turnCalls * 100 / turns, 1), periodic_calls: round(strat.periodicCalls * 100 / turns, 1),
            strategy_net_input: Math.round(strat.net * 100 / turns), strategy_output: Math.round(strat.output * 100 / turns),
            turn_net_input: Math.round(strat.turnNet * 100 / turns), periodic_net_input: Math.round(strat.periodicNet * 100 / turns),
            recorder_calls: round(rec.calls * 100 / turns, 1), recorder_net_input: Math.round(rec.net * 100 / turns), recorder_output: Math.round(rec.output * 100 / turns)
          },
          per_user_day: {
            turns: round(turns / userDays, 1),
            strategy_calls: round(strat.calls / userDays, 2), turn_calls: round(strat.turnCalls / userDays, 2), periodic_calls: round(strat.periodicCalls / userDays, 2),
            strategy_net_input: Math.round(strat.net / userDays), strategy_output: Math.round(strat.output / userDays),
            recorder_calls: round(rec.calls / userDays, 2), recorder_net_input: Math.round(rec.net / userDays)
          }
        }
      };
      // Groups whose occurrences have a gap of more than 7 days: how many pieces they end up in.
      if (intake === "gold") {
        const rows = [];
        for (const p of personas) {
          const days = new Map();
          for (const r of p.records) if (r.label.kind === "new_work") (days.get(r.label.group_id) ?? days.set(r.label.group_id, []).get(r.label.group_id)).push(r.day);
          for (const split of p.score.grouping.all.splits) {
            if (split.kind === "near_miss" || split.recorded < 2) continue;
            const d = (days.get(split.group_id) ?? []).sort((a, b) => a - b);
            const maxGap = Math.max(0, ...d.slice(1).map((day, i) => day - d[i]));
            const pieces = Object.keys(split.pieces).filter(k => k !== "unassigned").length + (split.pieces.unassigned ?? 0);
            const largest = Math.max(0, ...Object.entries(split.pieces).filter(([k]) => k !== "unassigned").map(([, n]) => n));
            const timing = p.score.timing.groups.find(g => g.group_id === split.group_id);
            rows.push({ persona: p.persona, group_id: split.group_id, gap_over_7: maxGap > 7, max_gap: maxGap, recorded: split.recorded, pieces, largest_share: round(largest / split.recorded), status: timing?.status ?? null });
          }
        }
        const summarize = list => ({ groups: list.length, whole: list.filter(r => r.pieces === 1).length,
          mean_pieces: round(list.reduce((a, r) => a + r.pieces, 0) / (list.length || 1), 2), mean_largest_share: round(list.reduce((a, r) => a + r.largest_share, 0) / (list.length || 1)),
          on_time: list.filter(r => r.status === "on_time").length, due: list.filter(r => r.status && r.status !== "not_due" && r.status !== "shown_not_due").length });
        entry.gaps[`${strategy}|${run}`] = { gap_over_7: summarize(rows.filter(r => r.gap_over_7)), gap_up_to_7: summarize(rows.filter(r => !r.gap_over_7)),
          split_examples: rows.filter(r => r.gap_over_7 && r.pieces > 1) };
      }
    }
  }
  // Periodic-call size against records in its window.
  for (const row of calls.filter(r => r.kind === "daily_regroup" && r.window_records !== undefined)) {
    const strategy = `${row.tag.split("-")[0]}${row.model && row.model !== "gpt-6.2-astra" ? `@${row.model}` : ""}`;
    const bucket = row.window_records <= 10 ? "1-10" : row.window_records <= 20 ? "11-20" : row.window_records <= 40 ? "21-40" : row.window_records <= 80 ? "41-80" : row.window_records <= 120 ? "81-120" : "121+";
    const target = (entry.regroup_size[strategy] ??= {})[bucket] ??= { calls: 0, net: [], out: [], wall: [], cards: [] };
    target.calls++; target.net.push(row.input_tokens - fixedOf(row.model)); target.out.push(row.output_tokens); target.wall.push(row.wall_ms); target.cards.push(row.cards ?? 0);
  }
  for (const buckets of Object.values(entry.regroup_size)) for (const [bucket, t] of Object.entries(buckets))
    buckets[bucket] = { calls: t.calls, median_net_input: median(t.net), median_output: median(t.out), median_wall_s: round(median(t.wall) / 1000, 1), median_cards: median(t.cards) };
}
await writeFile(path.resolve(options.out), JSON.stringify(report, null, 2));
for (const [set, entry] of Object.entries(report)) {
  console.log(`\n## ${set}`);
  console.log("| run | P | R | B3 | on-time/due | shown | strat calls/100 (turn+periodic) | net in/100 | out/100 | per user-day: turns, calls, net in |");
  for (const [key, r] of Object.entries(entry.runs).sort()) {
    const c = r.cost;
    console.log(`| ${key} ${JSON.stringify(r.models)} | ${r.grouping.pairwise_precision} | ${r.grouping.pairwise_recall} | ${r.grouping.bcubed_f1} | ${r.timing.on_time}/${r.timing.due_groups} | ${r.timing.shown_by_end} | ${c.per_100_turns.strategy_calls} (${c.per_100_turns.turn_calls}+${c.per_100_turns.periodic_calls}) | ${c.per_100_turns.strategy_net_input} | ${c.per_100_turns.strategy_output} | ${c.per_user_day.turns}, ${c.per_user_day.strategy_calls}, ${c.per_user_day.strategy_net_input} |`);
  }
  console.log("regroup size", JSON.stringify(entry.regroup_size));
  console.log("gaps", JSON.stringify(Object.fromEntries(Object.entries(entry.gaps).map(([k, v]) => [k, { over7: v.gap_over_7, upto7: v.gap_up_to_7 }]))));
}
