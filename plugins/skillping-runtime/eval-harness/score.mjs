// Scores one persona replay against its labels, and aggregates persona scores.
import { pauseEndsAt, RECOMMENDATION_PACES } from "../dist/config.js";

const POSITIVE = new Set(["new_work"]);
const NEGATIVE = new Set(["continuation", "retry", "format_edit", "chitchat", "control", "sensitive"]);
const ratio = (part, whole) => whole ? part / whole : null;
const round = value => value === null || value === undefined ? null : Math.round(value * 1000) / 1000;

/** Per-turn system outcome joined from tool calls and the Runtime database. */
export function turnOutcomes(replay) {
  const byCodexTurn = new Map();
  const outcomes = replay.turns.map(record => {
    const stage = record.tool_calls.find(call => call.name === "stage_prompt");
    const staged = Boolean(stage?.result?.hookSpecificOutput?.additionalContext);
    // Shipped before 2026-11-30: observe_turn extract/review. Since then: record_turn (kind), then an optional belongs_to check.
    const extracts = record.tool_calls.filter(call => (call.name === "observe_turn" && call.arguments?.phase === "extract") ||
      (call.name === "record_turn" && call.arguments?.kind !== undefined));
    const reviews = record.tool_calls.filter(call => (call.name === "observe_turn" && call.arguments?.phase === "review") ||
      (call.name === "record_turn" && call.arguments?.belongs_to !== undefined));
    const evidence = record.tool_calls.filter(call => call.name === "get_review_evidence");
    const recommendationCall = record.tool_calls.find(call => call.result?.recommendation_instructions);
    const finish = record.tool_calls.filter(call => call.name === "finish_recommendation");
    const controlCalls = record.tool_calls.filter(call => call.name === "control");
    const controls = controlCalls.map(call => call.arguments?.command);
    // A timed pause explains silence only until it ends on the simulated clock.
    const pauseEnds = controlCalls.filter(call => /^pause_/u.test(call.arguments?.command ?? "") && call.result?.status === "ok")
      .map(call => pauseEndsAt(call.arguments, call.simulated_at ?? record.simulated_at));
    const outcome = {
      turn_id: record.turn_id, chat_id: record.chat_id, day: record.day, simulated_at: record.simulated_at, label: record.label,
      staged, extract_calls: extracts.length, review_calls: reviews.length, evidence_calls: evidence.length,
      disposition: extracts.at(-1)?.arguments?.disposition ?? extracts.at(-1)?.arguments?.kind ?? null,
      recommendation_requested: Boolean(recommendationCall),
      finish: finish.map(call => ({ status: call.arguments?.status, count: call.arguments?.recommendation_count ?? null,
        result: call.result?.status ?? null })),
      controls, pause_ends: pauseEnds,
      shown: record.recommended.length > 0,
      recommended: record.recommended.map(row => row.id ?? `unresolved:${row.name}`),
      inspected: record.inspected_skills,
      queries: record.skill_calls.filter(call => call.command === "find").map(call => call.query),
      web_commands: record.events.filter(event => event.type === "command" &&
        /Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\bcurl\b|\bwget\b|https?:\/\//iu.test(event.command) && !/skills (find|use|leaderboard)/u.test(event.command)).length,
      recorded: false, workflow_id: null, codex_failed: record.codex_exit !== 0
    };
    if (stage) byCodexTurn.set(`${stage.arguments.session_id}\0${stage.arguments.turn_id}`, outcome);
    return outcome;
  });
  for (const row of replay.database.observations) {
    const outcome = byCodexTurn.get(`${row.session_id}\0${row.turn_id}`);
    if (!outcome) continue;
    outcome.recorded = true;
    outcome.workflow_id ??= row.workflow_id ?? null;
  }
  const dispatchByTurn = new Map(replay.database.dispatches.filter(d => d.turn_id).map(d => [`${d.session_id}\0${d.turn_id}`, d]));
  for (const [key, outcome] of byCodexTurn) {
    const dispatch = dispatchByTurn.get(key);
    if (dispatch) outcome.dispatch = { workflow_id: dispatch.workflow_id, state: dispatch.state, count: dispatch.recommendation_count };
  }
  return outcomes;
}

function intakeScore(outcomes) {
  const byKind = {};
  for (const outcome of outcomes) {
    const kind = outcome.label.kind;
    const entry = byKind[kind] ??= { turns: 0, recorded: 0 };
    entry.turns++;
    if (outcome.recorded) entry.recorded++;
  }
  const positives = outcomes.filter(o => POSITIVE.has(o.label.kind));
  const negatives = outcomes.filter(o => NEGATIVE.has(o.label.kind));
  const truePositive = positives.filter(o => o.recorded).length;
  const falsePositive = negatives.filter(o => o.recorded).length;
  const correct = truePositive + negatives.filter(o => !o.recorded).length;
  return {
    new_work_recorded_rate: round(ratio(truePositive, positives.length)),
    follow_up_wrongly_recorded_rate: round(ratio(falsePositive, negatives.length)),
    recorded_precision: round(ratio(truePositive, truePositive + falsePositive)),
    accuracy: round(ratio(correct, positives.length + negatives.length)),
    one_off_recorded_rate: round(ratio(byKind.one_off?.recorded ?? 0, byKind.one_off?.turns ?? 0)),
    by_kind: Object.fromEntries(Object.entries(byKind).map(([kind, value]) => [kind, { ...value, rate: round(value.recorded / value.turns) }])),
    counts: { new_work: positives.length, new_work_recorded: truePositive, negatives: negatives.length, negatives_recorded: falsePositive },
    errors: {
      missed_new_work: positives.filter(o => !o.recorded).map(o => o.turn_id),
      recorded_follow_ups: negatives.filter(o => o.recorded).map(o => o.turn_id)
    }
  };
}

export function clusteringMetrics(items) {
  // items: [{ truth, predicted }]
  let pairsBoth = 0, pairsTruth = 0, pairsPredicted = 0;
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const sameTruth = items[i].truth === items[j].truth, samePredicted = items[i].predicted === items[j].predicted;
    if (sameTruth) pairsTruth++;
    if (samePredicted) pairsPredicted++;
    if (sameTruth && samePredicted) pairsBoth++;
  }
  let precision = 0, recall = 0;
  for (const item of items) {
    const predicted = items.filter(other => other.predicted === item.predicted);
    const truth = items.filter(other => other.truth === item.truth);
    const both = predicted.filter(other => other.truth === item.truth).length;
    precision += both / predicted.length;
    recall += both / truth.length;
  }
  precision /= items.length || 1;
  recall /= items.length || 1;
  return {
    items: items.length,
    pairwise_precision: round(ratio(pairsBoth, pairsPredicted)),
    pairwise_recall: round(ratio(pairsBoth, pairsTruth)),
    bcubed_precision: round(items.length ? precision : null),
    bcubed_recall: round(items.length ? recall : null),
    bcubed_f1: round(items.length && precision + recall ? 2 * precision * recall / (precision + recall) : null)
  };
}

function groupingScore(outcomes, persona) {
  const work = outcomes.filter(o => o.label.kind === "new_work" || o.label.kind === "one_off");
  const truthOf = o => o.label.kind === "one_off" ? `one_off:${o.turn_id}` : o.label.group_id;
  const predictedOf = o => o.workflow_id !== null ? `wf:${o.workflow_id}` : `none:${o.turn_id}`;
  const recorded = work.filter(o => o.recorded);
  const unassigned = recorded.filter(o => o.workflow_id === null);
  // How each labeled group was split across Workflows, and what else each Workflow absorbed.
  const groups = persona.groups.map(group => {
    const members = work.filter(o => o.label.kind === "new_work" && o.label.group_id === group.group_id);
    const workflows = {};
    for (const member of members) {
      const key = member.recorded ? (member.workflow_id ?? "unassigned") : "not_recorded";
      workflows[key] = (workflows[key] ?? 0) + 1;
    }
    return { group_id: group.group_id, kind: group.kind, occurrences: members.length, workflows };
  });
  const workflowMembers = {};
  for (const o of recorded.filter(o => o.workflow_id !== null)) (workflowMembers[o.workflow_id] ??= []).push(truthOf(o));
  return {
    among_recorded: clusteringMetrics(recorded.map(o => ({ truth: truthOf(o), predicted: predictedOf(o) }))),
    end_to_end: clusteringMetrics(work.map(o => ({ truth: truthOf(o), predicted: o.recorded ? predictedOf(o) : `none:${o.turn_id}` }))),
    unassigned_share_of_recorded: round(ratio(unassigned.length, recorded.length)),
    unassigned_turns: unassigned.map(o => o.turn_id),
    groups,
    workflows: Object.fromEntries(Object.entries(workflowMembers).map(([id, truths]) => [id, truths]))
  };
}

/** Labeled turn at which the pace threshold is first met for each group. */
function labeledThreshold(outcomes, groupId, pace) {
  const conditions = RECOMMENDATION_PACES[pace];
  let count = 0;
  const chats = new Set();
  for (const o of outcomes) {
    if (o.label.kind !== "new_work" || o.label.group_id !== groupId) continue;
    count++;
    chats.add(o.chat_id);
    if (count >= conditions.min_occurrences && chats.size >= conditions.min_chats) return o;
  }
  return null;
}

function majorityGroup(outcomes, workflowId) {
  const counts = {};
  for (const o of outcomes) if (o.workflow_id === workflowId && o.label.group_id) counts[o.label.group_id] = (counts[o.label.group_id] ?? 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function recommendationEvents(outcomes) {
  return outcomes.filter(o => o.recommendation_requested).map(o => {
    const workflowId = o.dispatch?.workflow_id ?? o.workflow_id;
    return {
      turn_id: o.turn_id, day: o.day, workflow_id: workflowId,
      group_id: majorityGroup(outcomes, workflowId) ?? o.label.group_id ?? null,
      turn_group_id: o.label.group_id ?? null,
      shown: o.shown, recommended: o.recommended, inspected: o.inspected, queries: o.queries, finish: o.finish
    };
  });
}

function timingAndQuality(outcomes, persona, pace) {
  const events = recommendationEvents(outcomes);
  const order = new Map(outcomes.map((o, index) => [o.turn_id, index]));
  // A control turn that switched recommendations off or paused them (and none turned them back on before) explains silence.
  const offAt = outcome => {
    let off = false, pausedUntil = 0;
    for (const o of outcomes.slice(0, order.get(outcome.turn_id) + 1)) {
      if (o.controls.includes("disable_recommendations") || o.controls.includes("disable_detection")) off = true;
      pausedUntil = Math.max(pausedUntil, ...o.pause_ends);
      if (o.controls.includes("enable_recommendations") || o.controls.includes("enable_detection")) { off = false; pausedUntil = 0; }
    }
    return off || pausedUntil > (outcome.simulated_at ?? 0);
  };
  const groups = persona.groups.map(group => {
    const threshold = labeledThreshold(outcomes, group.group_id, pace);
    const mine = events.filter(event => event.group_id === group.group_id);
    const shown = mine.filter(event => event.shown);
    const first = shown[0] ?? null;
    let timing;
    if (!threshold) timing = first ? "too_early" : "not_due";
    else if (!first) timing = offAt(threshold) ? "recommendations_off" : "never";
    else {
      const delta = order.get(first.turn_id) - order.get(threshold.turn_id);
      timing = delta < 0 ? "too_early" : delta === 0 ? "on_time" : "too_late";
    }
    const lateBy = threshold && first ? outcomes.slice(order.get(threshold.turn_id) + 1, order.get(first.turn_id) + 1)
      .filter(o => o.label.kind === "new_work" && o.label.group_id === group.group_id).length : null;
    const gold = new Map(group.gold_skills.map(skill => [skill.id, skill.grade]));
    const negatives = new Set(group.hard_negative_skills.map(skill => skill.id));
    const top3 = first ? first.recommended.slice(0, 3) : [];
    const everRecommended = [...new Set(shown.flatMap(event => event.recommended))];
    return {
      group_id: group.group_id, kind: group.kind, anchor_skill: group.anchor_skill ?? null,
      threshold_turn: threshold?.turn_id ?? null, threshold_day: threshold?.day ?? null,
      first_attempt_turn: mine[0]?.turn_id ?? null, first_shown_turn: first?.turn_id ?? null, first_shown_day: first?.day ?? null,
      timing, late_by_occurrences: timing === "too_late" ? lateBy : null,
      attempts: mine.length, shown_count: shown.length,
      first_top3: top3,
      anchor_in_top3: group.anchor_skill ? (first ? top3.includes(group.anchor_skill) : false) : null,
      gold_in_top3: group.gold_skills.length ? (first ? top3.some(id => gold.has(id)) : false) : null,
      anchor_ever_recommended: group.anchor_skill ? everRecommended.includes(group.anchor_skill) : null,
      anchor_ever_inspected: group.anchor_skill ? mine.some(event => event.inspected.includes(group.anchor_skill)) : null,
      hard_negative_recommended: everRecommended.filter(id => negatives.has(id)),
      stayed_quiet: group.kind === "recurring_no_skill" ? shown.length === 0 : null,
      queries: mine.flatMap(event => event.queries)
    };
  });
  const unattributed = events.filter(event => !persona.groups.some(group => group.group_id === event.group_id));
  return { groups, events, unattributed_events: unattributed };
}

function costScore(replay, outcomes) {
  const stages = {};
  const add = (stage, record) => {
    const entry = stages[stage] ??= { turns: 0, wall_ms: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, tool_calls: 0, skillping_calls: 0, shell_commands: 0 };
    entry.turns++;
    entry.wall_ms += record.wall_ms;
    for (const key of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"]) entry[key] += record.usage?.[key] ?? 0;
    const commands = record.events.filter(event => event.type === "command").length;
    const mcp = record.events.filter(event => event.type === "mcp").length;
    entry.tool_calls += commands + mcp;
    entry.skillping_calls += record.tool_calls.filter(call => call.name !== "stage_prompt" && call.name !== "claim_dispatch").length;
    entry.shell_commands += commands;
  };
  const timeSplit = { intake_ms: 0, review_ms: 0, recommendation_ms: 0 };
  replay.turns.forEach((record, index) => {
    const outcome = outcomes[index];
    const stage = !outcome.staged ? "not_staged"
      : outcome.recommendation_requested ? "recommendation"
      : outcome.review_calls || outcome.evidence_calls ? "review"
      : "extract_only";
    add(stage, record);
    const calls = record.tool_calls;
    const lastExtract = calls.filter(call => (call.name === "observe_turn" && call.arguments?.phase === "extract") ||
      (call.name === "record_turn" && call.arguments?.kind !== undefined)).at(-1);
    const lastReview = calls.filter(call => call.name === "get_review_evidence" || (call.name === "observe_turn" && call.arguments?.phase === "review") ||
      (call.name === "record_turn" && call.arguments?.belongs_to !== undefined)).at(-1);
    const recommendationAt = calls.find(call => call.result?.recommendation_instructions)?.at_ms;
    const finishAt = calls.filter(call => call.name === "finish_recommendation").at(-1)?.at_ms;
    if (lastExtract) timeSplit.intake_ms += lastExtract.at_ms;
    if (lastReview && lastExtract) timeSplit.review_ms += Math.max(0, lastReview.at_ms - lastExtract.at_ms);
    if (recommendationAt !== undefined) timeSplit.recommendation_ms += Math.max(0, (finishAt ?? record.wall_ms) - recommendationAt);
  });
  const totals = Object.values(stages).reduce((sum, entry) => {
    for (const [key, value] of Object.entries(entry)) sum[key] = (sum[key] ?? 0) + value;
    return sum;
  }, {});
  // Background calls the Runtime made itself (daily regroup), outside any turn.
  const background = (replay.background ?? []).reduce((sum, call) => {
    sum.calls++;
    sum.failed += call.exit === 0 ? 0 : 1;
    sum.wall_ms += call.wall_ms ?? 0;
    for (const key of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"]) sum[key] += call.usage?.[key] ?? 0;
    return sum;
  }, { calls: 0, failed: 0, wall_ms: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
  return { turns: replay.turns.length, totals, stages, time_split: timeSplit, background,
    estimated_model_requests: (totals.tool_calls ?? 0) + replay.turns.length + background.calls };
}

export function scorePersona(persona, replay, { pace = "balanced" } = {}) {
  const outcomes = turnOutcomes(replay);
  const labeled = { ...persona, chats: persona.chats };
  const timing = timingAndQuality(outcomes, labeled, pace);
  const shownEvents = timing.events.filter(event => event.shown).length;
  return {
    turns: outcomes.length,
    intake: intakeScore(outcomes),
    grouping: groupingScore(outcomes, persona),
    timing_and_recommendation: timing,
    recommendations_per_100_turns: round(ratio(shownEvents * 100, outcomes.length)),
    recommendation_attempts_per_100_turns: round(ratio(timing.events.length * 100, outcomes.length)),
    cost: costScore(replay, outcomes),
    codex_failures: outcomes.filter(o => o.codex_failed).map(o => o.turn_id),
    web_access_attempts: outcomes.filter(o => o.web_commands > 0).map(o => o.turn_id),
    outcomes
  };
}

const mean = values => { const kept = values.filter(value => value !== null && value !== undefined); return kept.length ? round(kept.reduce((a, b) => a + b, 0) / kept.length) : null; };

export function aggregate(scored, settings) {
  const byRun = {};
  for (const item of scored) (byRun[item.run] ??= []).push(item);
  const summarize = items => {
    const groups = items.flatMap(item => item.score.timing_and_recommendation.groups);
    const recurring = groups.filter(group => group.kind !== "near_miss");
    const anchored = groups.filter(group => group.anchor_skill);
    const noSkill = groups.filter(group => group.kind === "recurring_no_skill");
    const sum = key => items.reduce((total, item) => total + item.score.intake.counts[key], 0);
    const turns = items.reduce((total, item) => total + item.score.turns, 0);
    const shown = items.reduce((total, item) => total + item.score.timing_and_recommendation.events.filter(e => e.shown).length, 0);
    const attempts = items.reduce((total, item) => total + item.score.timing_and_recommendation.events.length, 0);
    const cost = items.reduce((total, item) => {
      for (const [key, value] of Object.entries(item.score.cost.totals)) total[key] = (total[key] ?? 0) + value;
      return total;
    }, {});
    const stages = {};
    for (const item of items) for (const [stage, entry] of Object.entries(item.score.cost.stages)) {
      const target = stages[stage] ??= {};
      for (const [key, value] of Object.entries(entry)) target[key] = (target[key] ?? 0) + value;
    }
    const background = items.reduce((total, item) => {
      for (const [key, value] of Object.entries(item.score.cost.background ?? {})) total[key] = (total[key] ?? 0) + value;
      return total;
    }, {});
    const timeSplit = items.reduce((total, item) => {
      for (const [key, value] of Object.entries(item.score.cost.time_split)) total[key] = (total[key] ?? 0) + value;
      return total;
    }, {});
    const timingCounts = {};
    for (const group of recurring) timingCounts[group.timing] = (timingCounts[group.timing] ?? 0) + 1;
    const per100 = value => round(value * 100 / turns);
    return {
      personas: items.map(item => item.persona), turns,
      intake: {
        new_work_recorded_rate: round(sum("new_work_recorded") / sum("new_work")),
        follow_up_wrongly_recorded_rate: round(sum("negatives_recorded") / sum("negatives")),
        recorded_precision: round(sum("new_work_recorded") / (sum("new_work_recorded") + sum("negatives_recorded"))),
        by_kind: items.reduce((total, item) => {
          for (const [kind, value] of Object.entries(item.score.intake.by_kind)) {
            const entry = total[kind] ??= { turns: 0, recorded: 0 };
            entry.turns += value.turns; entry.recorded += value.recorded;
          }
          return total;
        }, {})
      },
      grouping: {
        mean_bcubed_f1_among_recorded: mean(items.map(item => item.score.grouping.among_recorded.bcubed_f1)),
        mean_pairwise_precision_among_recorded: mean(items.map(item => item.score.grouping.among_recorded.pairwise_precision)),
        mean_pairwise_recall_among_recorded: mean(items.map(item => item.score.grouping.among_recorded.pairwise_recall)),
        mean_bcubed_f1_end_to_end: mean(items.map(item => item.score.grouping.end_to_end.bcubed_f1)),
        mean_unassigned_share: mean(items.map(item => item.score.grouping.unassigned_share_of_recorded))
      },
      timing: { recurring_groups: recurring.length, due_groups: recurring.filter(g => g.threshold_turn).length, ...timingCounts },
      recommendation: {
        anchored_groups: anchored.length,
        anchor_in_first_top3: anchored.filter(group => group.anchor_in_top3).length,
        gold_in_first_top3: anchored.filter(group => group.gold_in_top3).length,
        anchor_ever_recommended: anchored.filter(group => group.anchor_ever_recommended).length,
        anchored_groups_with_any_recommendation: anchored.filter(group => group.shown_count > 0).length,
        anchor_in_top3_given_recommended: round(ratio(anchored.filter(g => g.anchor_in_top3).length, anchored.filter(g => g.shown_count > 0).length)),
        groups_with_hard_negative_recommended: groups.filter(group => group.hard_negative_recommended.length).length,
        no_skill_groups: noSkill.length,
        no_skill_stayed_quiet: noSkill.filter(group => group.stayed_quiet).length,
        near_miss_groups_with_recommendation: groups.filter(group => group.kind === "near_miss" && group.shown_count > 0).length,
        recommendations_shown: shown, recommendation_attempts: attempts,
        recommendations_per_100_turns: per100(shown), attempts_per_100_turns: per100(attempts)
      },
      cost: {
        totals: cost,
        per_100_turns: Object.fromEntries(Object.entries(cost).map(([key, value]) => [key, per100(value)])),
        stages, time_split_ms: timeSplit,
        background, background_per_100_turns: Object.fromEntries(Object.entries(background).map(([key, value]) => [key, per100(value)])),
        estimated_model_requests: (cost.tool_calls ?? 0) + turns + (background.calls ?? 0)
      }
    };
  };
  const runs = Object.fromEntries(Object.entries(byRun).map(([run, items]) => [`run-${run}`, summarize(items)]));
  const perPersonaRuns = {};
  for (const item of scored) (perPersonaRuns[item.persona] ??= []).push(item);
  const spread = Object.fromEntries(Object.entries(perPersonaRuns).filter(([, items]) => items.length > 1).map(([id, items]) => [id, items.map(item => ({
    run: item.run,
    new_work_recorded_rate: item.score.intake.new_work_recorded_rate,
    follow_up_wrongly_recorded_rate: item.score.intake.follow_up_wrongly_recorded_rate,
    bcubed_f1: item.score.grouping.among_recorded.bcubed_f1,
    timing: Object.fromEntries(item.score.timing_and_recommendation.groups.map(group => [group.group_id, group.timing])),
    first_top3: Object.fromEntries(item.score.timing_and_recommendation.groups.filter(g => g.first_top3.length).map(group => [group.group_id, group.first_top3])),
    recommendations_per_100_turns: item.score.recommendations_per_100_turns
  }))]));
  return { settings, runs, run_to_run_spread: spread };
}
