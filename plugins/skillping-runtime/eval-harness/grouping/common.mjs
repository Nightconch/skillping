// Shared pieces of the grouping simulator: turn schedule, the record store, group cards and the
// pace threshold (the shipped balanced pace and window).
import { RECOMMENDATION_PACES, RECOMMENDATION_WINDOW_DAYS } from "../../dist/config.js";

export const PACE = { ...RECOMMENDATION_PACES.balanced, window_days: RECOMMENDATION_WINDOW_DAYS };

export const VERBS = ["fix", "debug", "add", "build", "refactor", "migrate", "review", "audit", "test", "write",
  "edit", "translate", "summarize", "analyze", "compare", "clean", "convert", "extract", "format", "plan",
  "explain", "optimize", "document", "design", "research", "generate", "report", "check", "prepare", "organize"];

/** Seeded PRNG (mulberry32) for the shuffled-order run. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Turns in replay order: day, then chat order, then turn order. With `shuffleSeed`, the order of
 * chats within each day is shuffled (turns of one chat keep their order).
 */
export function scheduleTurns(persona, { shuffleSeed = null } = {}) {
  const turns = [];
  persona.chats.forEach((chat, chatIndex) => chat.turns.forEach((turn, turnIndex) =>
    turns.push({ ...turn, chat_id: chat.chat_id, workspace: chat.workspace, chatIndex, turnIndex })));
  const chatRank = new Map(persona.chats.map((chat, index) => [chat.chat_id, index]));
  const perDayRank = new Map();
  if (shuffleSeed !== null) {
    const random = rng(shuffleSeed);
    const days = [...new Set(turns.map(turn => turn.day))];
    for (const day of days) {
      const chats = [...new Set(turns.filter(turn => turn.day === day).map(turn => turn.chat_id))];
      for (let i = chats.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [chats[i], chats[j]] = [chats[j], chats[i]]; }
      chats.forEach((chat, index) => perDayRank.set(`${day}\0${chat}`, index));
    }
  }
  const rankOf = turn => shuffleSeed === null ? chatRank.get(turn.chat_id) : perDayRank.get(`${turn.day}\0${turn.chat_id}`);
  turns.sort((a, b) => a.day - b.day || rankOf(a) - rankOf(b) || a.turnIndex - b.turnIndex);
  turns.forEach((turn, index) => { turn.order = index; });
  return turns;
}

/** Earlier user turns of the same chat, as the post-turn recorder would see them. */
export function chatContext(persona, turn, limit = 8) {
  const chat = persona.chats.find(c => c.chat_id === turn.chat_id);
  const index = chat.turns.findIndex(t => t.turn_id === turn.turn_id);
  return chat.turns.slice(Math.max(0, index - limit), index).map(t => ({ turn_id: t.turn_id, day: t.day, text: t.text }));
}

export function recordLine(record, { keywords }) {
  const tags = keywords && record.keywords?.length ? ` [${record.keywords.join(", ")}]` : "";
  return `${record.id} (day ${record.day}, chat ${record.chat_id}): ${record.summary}${tags}`;
}

/** Text block describing one group for a prompt. */
export function groupCard(group, records, { keywords, examples = 3 }) {
  const members = group.members.map(id => records.get(id));
  const shown = [members[0], ...members.slice(1).slice(-(examples - 1))].filter(Boolean);
  const lines = [`- ${group.id} "${group.name}" (${members.length} records)`, `  includes: ${group.definition}`];
  if (group.not_this) lines.push(`  not this: ${group.not_this}`);
  if (keywords) {
    const counts = new Map();
    for (const member of members) for (const tag of member.keywords ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag]) => tag);
    if (top.length) lines.push(`  keywords: ${top.join(", ")}`);
  }
  for (const member of shown) lines.push(`  e.g. ${member.summary}`);
  return lines.join("\n");
}

/** Whether a set of records meets the pace threshold within the window ending on `day`. */
export function meetsThreshold(memberRecords, day) {
  const recent = memberRecords.filter(record => record.day > day - PACE.window_days);
  return recent.length >= PACE.min_occurrences && new Set(recent.map(record => record.chat_id)).size >= PACE.min_chats;
}

export const GROUPING_RULES = [
  "Same group = the same reusable piece of work: the same kind of goal, done with the same method, producing the same kind of output.",
  "Put requests together even when they are worded very differently, come from different chats or projects, are short and only clear from context, or mix languages.",
  "Keep requests apart when they share a topic, a file type or a project but the method or the goal differs (for example explaining why a query is slow vs rewriting it and benchmarking).",
  "One-time tasks that are unlikely to recur may stay alone."
].join("\n");
