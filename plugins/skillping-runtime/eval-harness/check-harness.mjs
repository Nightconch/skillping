// Offline checks for the evaluation harness: scoring math, answer parsing, ordering and pool search.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clusteringMetrics, scorePersona } from "./score.mjs";
import { parseRecommendations, resolveRecommendation, scheduleTurns } from "./replay.mjs";
import { loadPool, searchPool, tokenize } from "./pool.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pool = { entries: [
  { id: "anthropics/skills@xlsx", source: "anthropics/skills", name: "xlsx" },
  { id: "open.feishu.cn@lark-sheets", source: "open.feishu.cn", name: "lark-sheets" }
] };

test("clustering metrics match a hand-computed example", () => {
  // truth {a,b,c} {d}; predicted {a,b} {c,d}
  const metrics = clusteringMetrics([
    { truth: "A", predicted: "1" }, { truth: "A", predicted: "1" }, { truth: "A", predicted: "2" }, { truth: "B", predicted: "2" }
  ]);
  assert.equal(metrics.pairwise_precision, 0.5); // 1 of 2 predicted pairs is correct
  assert.equal(metrics.pairwise_recall, 0.333); // 1 of 3 true pairs is found
  assert.equal(metrics.bcubed_precision, 0.75);
  assert.equal(metrics.bcubed_recall, 0.667);
});

test("recommendation table rows are parsed in order and resolved to pool ids", () => {
  const rows = parseRecommendations([
    "[stand-in] done", "", "---", "", "#### 可能用得上的 Skill", "", "| Skill | 适合的理由 | 明显限制 |", "|---|---|---|",
    "| [xlsx（已安装）](https://skills.sh/anthropics/skills/xlsx) | a | b |",
    "| [lark-sheets](https://skills.sh/open.feishu.cn/lark-sheets) | a | b |"
  ].join("\n"));
  assert.deepEqual(rows.map(row => row.name), ["xlsx", "lark-sheets"]);
  assert.deepEqual(rows.map(row => resolveRecommendation(row, pool, [])), ["anthropics/skills@xlsx", "open.feishu.cn@lark-sheets"]);
  assert.deepEqual(parseRecommendations("[stand-in] no table here"), []);
});

test("turns replay by day, then chat order, then turn order", () => {
  const order = scheduleTurns({ chats: [
    { chat_id: "C1", workspace: null, turns: [{ turn_id: "C1-T1", day: 1 }, { turn_id: "C1-T2", day: 3 }] },
    { chat_id: "C2", workspace: null, turns: [{ turn_id: "C2-T1", day: 2 }, { turn_id: "C2-T2", day: 3 }] }
  ] });
  assert.deepEqual(order.map(turn => turn.turn_id), ["C1-T1", "C2-T1", "C1-T2", "C2-T2"]);
  assert.ok(order.every((turn, index) => index === 0 || turn.simulatedAt > order[index - 1].simulatedAt));
});

test("intake, grouping and timing are scored from tool calls and the database", () => {
  const label = (kind, group) => ({ kind, group_id: group, continues: null });
  const turns = ["T1", "T2", "T3", "T4", "T5"].map((id, index) => ({
    turn_id: id, chat_id: `C${index}`, day: index + 1, label: index === 1 ? label("continuation", "G1") : label("new_work", "G1"),
    codex_exit: 0, wall_ms: 1000, usage: null, events: [], skill_calls: [], inspected_skills: [],
    recommended: id === "T5" ? [{ name: "xlsx", link: "", id: "anthropics/skills@xlsx" }] : [],
    tool_calls: [
      { name: "stage_prompt", arguments: { session_id: `S${index}`, turn_id: id }, result: { hookSpecificOutput: { additionalContext: "x" } }, at_ms: 1 },
      ...(id === "T5" ? [{ name: "observe_turn", arguments: { phase: "extract" }, result: { status: "accepted", recommendation_instructions: "{}" }, at_ms: 2 }] : [])
    ]
  }));
  const database = { observations: ["T1", "T3", "T4", "T5"].map((id, index) => ({
    session_id: `S${["T1", "T2", "T3", "T4", "T5"].indexOf(id)}`, turn_id: id, workflow_id: index === 0 ? 2 : 1 })), workflows: [], dispatches: [] };
  const persona = { groups: [{ group_id: "G1", kind: "recurring_with_skill", anchor_skill: "anthropics/skills@xlsx",
    gold_skills: [{ id: "anthropics/skills@xlsx", grade: 2 }], hard_negative_skills: [] }] };
  const score = scorePersona(persona, { turns, database }, { pace: "eager" });
  assert.equal(score.intake.new_work_recorded_rate, 1);
  assert.equal(score.intake.follow_up_wrongly_recorded_rate, 0);
  assert.equal(score.grouping.among_recorded.pairwise_recall, 0.5); // T1 split from T3-T5
  const [group] = score.timing_and_recommendation.groups;
  assert.equal(group.threshold_turn, "T4"); // eager: 3 occurrences in 2 chats
  assert.equal(group.timing, "too_late");
  assert.equal(group.anchor_in_top3, true);
});

const poolDir = process.env.SKILLPING_EVAL_POOL ?? (process.env.SKILLPING_EVAL_DIR ? `${process.env.SKILLPING_EVAL_DIR}/skill-pool` : "");
test("pool search ranks the spreadsheet Skill for a spreadsheet query", { skip: !existsSync(poolDir) && "eval pool not present" }, () => {
  const loaded = loadPool(poolDir);
  assert.ok(searchPool(loaded, "excel spreadsheet cleanup", 10).some(entry => entry.id === "anthropics/skills@xlsx"));
  assert.deepEqual(searchPool(loaded, "", 10), []);
  assert.ok(tokenize("订单对账").includes("对账"));
});
