// Scores one simulated persona run: intake, grouping (pairwise, B-cubed, group counts, pending),
// trigger timing at the balanced pace, the counted Skill (strategy 4) and cost.
import { clusteringMetrics } from "../score.mjs";
import { meetsThreshold, PACE } from "./common.mjs";

const POSITIVE = new Set(["new_work"]);
const NEGATIVE = new Set(["continuation", "retry", "format_edit", "chitchat", "control", "sensitive"]);
const round = value => value === null || value === undefined || Number.isNaN(value) ? null : Math.round(value * 1000) / 1000;
const ratio = (a, b) => b ? a / b : null;

/** Labeled group a set of records mostly belongs to (follow-ups carry their parent's group). */
function majority(records) {
  const counts = {};
  for (const record of records) if (record.label.group_id && record.label.kind !== "one_off") counts[record.label.group_id] = (counts[record.label.group_id] ?? 0) + 1;
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best ? { group_id: best[0], purity: round(best[1] / records.length) } : { group_id: null, purity: 0 };
}

function intakeScore(turns, recordedTurns) {
  const positives = turns.filter(t => POSITIVE.has(t.label.kind)), negatives = turns.filter(t => NEGATIVE.has(t.label.kind));
  const oneOffs = turns.filter(t => t.label.kind === "one_off");
  const tp = positives.filter(t => recordedTurns.has(t.turn_id)), fp = negatives.filter(t => recordedTurns.has(t.turn_id));
  return {
    new_work: positives.length, new_work_recorded: tp.length, negatives: negatives.length, negatives_recorded: fp.length,
    one_off: oneOffs.length, one_off_recorded: oneOffs.filter(t => recordedTurns.has(t.turn_id)).length,
    new_work_recorded_rate: round(ratio(tp.length, positives.length)),
    follow_up_wrongly_recorded_rate: round(ratio(fp.length, negatives.length)),
    missed_new_work: positives.filter(t => !recordedTurns.has(t.turn_id)).map(t => t.turn_id),
    wrongly_recorded: fp.map(t => `${t.turn_id}:${t.label.kind}`)
  };
}

function grouping(persona, turns, result, subsetKinds) {
  const final = result.final.primary ?? result.final.groups;
  const keyOfRecord = new Map();
  for (const [key, members] of Object.entries(final)) for (const id of members) keyOfRecord.set(id, key);
  const recordOfTurn = new Map(result.records.map(r => [r.turn_id, r]));
  const kindOf = new Map(persona.groups.map(g => [g.group_id, g.kind]));
  const work = turns.filter(t => t.label.kind === "new_work" || t.label.kind === "one_off")
    .filter(t => !subsetKinds || (t.label.kind === "new_work" && subsetKinds.includes(kindOf.get(t.label.group_id))));
  const truthOf = t => t.label.kind === "one_off" ? `one_off:${t.turn_id}` : t.label.group_id;
  const predictedOf = t => { const record = recordOfTurn.get(t.turn_id); const key = record && keyOfRecord.get(record.id); return key ? `g:${key}` : `none:${t.turn_id}`; };
  const recorded = work.filter(t => recordOfTurn.has(t.turn_id));
  const scoreItems = items => clusteringMetrics(items.map(t => ({ truth: truthOf(t), predicted: predictedOf(t) })));
  const among = scoreItems(recorded), endToEnd = scoreItems(work);
  among.pairwise_f1 = among.pairwise_precision !== null && among.pairwise_recall !== null && among.pairwise_precision + among.pairwise_recall
    ? round(2 * among.pairwise_precision * among.pairwise_recall / (among.pairwise_precision + among.pairwise_recall)) : null;
  const splits = persona.groups.filter(g => !subsetKinds || subsetKinds.includes(g.kind)).map(group => {
    const members = recorded.filter(t => t.label.kind === "new_work" && t.label.group_id === group.group_id);
    const pieces = {};
    for (const t of members) { const p = predictedOf(t); const k = p.startsWith("none:") ? "unassigned" : p.slice(2); pieces[k] = (pieces[k] ?? 0) + 1; }
    return { group_id: group.group_id, kind: group.kind, recorded: members.length, pieces };
  });
  return { among_recorded: among, end_to_end: endToEnd, splits };
}

/** Labeled turn at which a group first meets the pace, in this run's order. */
function labeledThreshold(turns, groupId) {
  const seen = [];
  for (const t of turns) {
    if (t.label.kind !== "new_work" || t.label.group_id !== groupId) continue;
    seen.push({ day: t.day, chat_id: t.chat_id });
    if (meetsThreshold(seen, t.day)) return t;
  }
  return null;
}

function timing(persona, turns, result) {
  const byId = new Map(result.records.map(r => [r.id, r]));
  const order = new Map(turns.map(t => [t.turn_id, t.order]));
  const firstDue = new Map(), firstShown = new Map(), shows = [];
  for (const step of result.steps) {
    for (const key of step.due) {
      const members = (step.groups[key] ?? []).map(id => byId.get(id));
      const { group_id } = majority(members);
      if (group_id && !firstDue.has(group_id)) firstDue.set(group_id, { turn_id: step.turn_id, order: step.order, via: step.via, key });
    }
    if (step.shown) {
      const members = step.shown.members.map(id => byId.get(id));
      const { group_id, purity } = majority(members);
      const event = { turn_id: step.turn_id, order: step.order, key: step.shown.key, group_id, purity, size: members.length, skill_id: step.shown.skill_id };
      shows.push(event);
      if (group_id && !firstShown.has(group_id)) firstShown.set(group_id, event);
    }
  }
  const groups = persona.groups.map(group => {
    const threshold = labeledThreshold(turns, group.group_id);
    const due = firstDue.get(group.group_id) ?? null, shown = firstShown.get(group.group_id) ?? null;
    let status;
    if (!threshold) status = shown ? "shown_not_due" : "not_due";
    else if (!shown) status = "never";
    else status = shown.order === threshold.order ? "on_time" : shown.order < threshold.order ? "early" : "late";
    const lateBy = status === "late" ? turns.filter(t => t.order > threshold.order && t.order <= shown.order && t.label.kind === "new_work" && t.label.group_id === group.group_id).length : null;
    const gold = new Set(group.gold_skills.map(s => s.id));
    return {
      group_id: group.group_id, kind: group.kind, anchor_skill: group.anchor_skill ?? null,
      threshold_turn: threshold?.turn_id ?? null, first_due_turn: due?.turn_id ?? null, first_due_via: due?.via ?? null,
      first_shown_turn: shown?.turn_id ?? null, status, late_by_occurrences: lateBy,
      shown_purity: shown?.purity ?? null,
      counted_skill: shown?.skill_id ?? null,
      counted_skill_is_anchor: shown?.skill_id ? shown.skill_id === group.anchor_skill : null,
      counted_skill_is_gold: shown?.skill_id ? gold.has(shown.skill_id) : null
    };
  });
  const kindOf = new Map(persona.groups.map(g => [g.group_id, g.kind]));
  const spurious = shows.filter(s => !s.group_id || kindOf.get(s.group_id) === "near_miss" || !groups.find(g => g.group_id === s.group_id)?.threshold_turn);
  return { groups, shows, spurious_shows: spurious.length, first_show_purity_below_80: shows.filter(s => s.group_id && s.purity < 0.8).length };
}

export function costOf(calls) {
  const out = { calls: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, wall_ms: 0, by_kind: {}, by_phase: {} };
  for (const call of calls) {
    for (const bucket of [out, out.by_kind[call.kind] ??= { calls: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, wall_ms: 0 },
      out.by_phase[call.phase] ??= { calls: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, wall_ms: 0 }]) {
      bucket.calls++;
      for (const key of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "wall_ms"]) bucket[key] += call[key] ?? 0;
    }
  }
  return out;
}

export function scoreRun({ persona, turns, result, recorderCalls = [] }) {
  const recordedTurns = new Set(result.records.map(r => r.turn_id));
  const final = result.final.primary ?? result.final.groups;
  const assigned = new Set(Object.values(final).flat());
  const sizes = Object.values(final).map(m => m.length);
  const trueGroups = new Set(result.records.filter(r => r.label.kind === "new_work").map(r => r.label.group_id));
  return {
    turns: turns.length,
    records: result.records.length,
    intake: intakeScore(turns, recordedTurns),
    grouping: {
      all: grouping(persona, turns, result),
      anchored: grouping(persona, turns, result, ["recurring_with_skill"]),
      predicted_groups: sizes.length,
      predicted_groups_2plus: sizes.filter(n => n >= 2).length,
      true_groups: trueGroups.size,
      pending_share: round(ratio(result.records.filter(r => !assigned.has(r.id)).length, result.records.length))
    },
    timing: timing(persona, turns, result),
    cost: { strategy: costOf(result.calls), recorder: costOf(recorderCalls) }
  };
}

const mean = values => { const kept = values.filter(v => v !== null && v !== undefined); return kept.length ? round(kept.reduce((a, b) => a + b, 0) / kept.length) : null; };

/** Overall numbers for one strategy run across personas. */
export function aggregateRun(scores) {
  const groups = scores.flatMap(s => s.timing.groups);
  const due = groups.filter(g => g.threshold_turn && g.kind !== "near_miss");
  const count = status => due.filter(g => g.status === status).length;
  const anchoredDue = due.filter(g => g.kind === "recurring_with_skill");
  const turns = scores.reduce((a, s) => a + s.turns, 0);
  const sum = (pick) => scores.reduce((a, s) => a + pick(s), 0);
  const per100 = value => round(value * 100 / turns);
  const cost = side => ({
    calls_per_100: per100(sum(s => s.cost[side].calls)),
    input_tokens_per_100: per100(sum(s => s.cost[side].input_tokens)),
    cached_input_tokens_per_100: per100(sum(s => s.cost[side].cached_input_tokens)),
    output_tokens_per_100: per100(sum(s => s.cost[side].output_tokens)),
    wall_seconds_per_100: per100(sum(s => s.cost[side].wall_ms) / 1000)
  });
  const phase = name => ({
    calls_per_100: per100(sum(s => s.cost.strategy.by_phase[name]?.calls ?? 0)),
    input_tokens_per_100: per100(sum(s => s.cost.strategy.by_phase[name]?.input_tokens ?? 0)),
    output_tokens_per_100: per100(sum(s => s.cost.strategy.by_phase[name]?.output_tokens ?? 0)),
    wall_seconds_per_100: per100(sum(s => s.cost.strategy.by_phase[name]?.wall_ms ?? 0) / 1000)
  });
  const g = pick => mean(scores.map(s => pick(s.grouping)));
  return {
    personas: scores.length, turns,
    intake: {
      new_work_recorded_rate: round(sum(s => s.intake.new_work_recorded) / sum(s => s.intake.new_work)),
      follow_up_wrongly_recorded_rate: round(sum(s => s.intake.negatives_recorded) / sum(s => s.intake.negatives)),
      one_off_recorded_rate: round(sum(s => s.intake.one_off_recorded) / sum(s => s.intake.one_off))
    },
    grouping: {
      pairwise_precision: g(x => x.all.among_recorded.pairwise_precision),
      pairwise_recall: g(x => x.all.among_recorded.pairwise_recall),
      pairwise_f1: g(x => x.all.among_recorded.pairwise_f1),
      bcubed_precision: g(x => x.all.among_recorded.bcubed_precision),
      bcubed_recall: g(x => x.all.among_recorded.bcubed_recall),
      bcubed_f1: g(x => x.all.among_recorded.bcubed_f1),
      bcubed_f1_end_to_end: g(x => x.all.end_to_end.bcubed_f1),
      anchored_pairwise_precision: g(x => x.anchored.among_recorded.pairwise_precision),
      anchored_pairwise_recall: g(x => x.anchored.among_recorded.pairwise_recall),
      anchored_bcubed_f1: g(x => x.anchored.among_recorded.bcubed_f1),
      predicted_groups_2plus: sum(s => s.grouping.predicted_groups_2plus),
      predicted_groups: sum(s => s.grouping.predicted_groups),
      true_groups: sum(s => s.grouping.true_groups),
      pending_share: g(x => x.pending_share)
    },
    timing: {
      due_groups: due.length, on_time: count("on_time"), early: count("early"), late: count("late"), never: count("never"),
      shown_by_end: count("on_time") + count("early") + count("late"),
      mean_late_by_occurrences: mean(due.filter(x => x.status === "late").map(x => x.late_by_occurrences)),
      anchored_due: anchoredDue.length, anchored_on_time: anchoredDue.filter(x => x.status === "on_time").length,
      anchored_shown_by_end: anchoredDue.filter(x => ["on_time", "early", "late"].includes(x.status)).length,
      spurious_shows: sum(s => s.timing.spurious_shows),
      impure_shows: sum(s => s.timing.first_show_purity_below_80),
      counted_skill_is_anchor: anchoredDue.filter(x => x.counted_skill_is_anchor).length,
      counted_skill_is_gold: anchoredDue.filter(x => x.counted_skill_is_gold).length
    },
    cost: { recorder: cost("recorder"), strategy: cost("strategy"), strategy_turn: phase("turn"), strategy_periodic: phase("periodic") }
  };
}
