// Grouping-only simulator: feeds one persona's turns in time order, applies the intake decision,
// lets a strategy maintain groups, and logs every step (membership snapshot, due and shown events).
import { meetsThreshold } from "./common.mjs";

const overlap = (a, b) => { const set = new Set(b); return a.filter(x => set.has(x)).length; };

/**
 * intake: "gold" records labeled new_work and one_off turns; "model" records what the recorder decided.
 * Returns { steps, records, calls, final } for scoring.
 */
export async function simulate({ persona, turns, recorder, strategy, intake, model, tag, log }) {
  const records = new Map();
  const calls = [];
  const steps = [];
  let shownKeys = new Set();
  let previous = new Map();
  const ctxBase = {
    records,
    isShown: key => shownKeys.has(key),
    // `extra` (e.g. records in a regroup window) is attached to the logged cost row.
    call: async (kind, phase, prompt, validate, sanitize, extra) => {
      const { value, meta } = await model.call({ tag, kind, phase, prompt, validate, sanitize, log: row => log({ ...row, ...extra }) });
      calls.push({ ...meta, ...extra });
      return { value, meta };
    }
  };
  const membership = () => strategy.groups();
  // A group inherits "already shown" when it holds at least half of a previously shown group.
  const carryShown = current => {
    const next = new Set();
    for (const [key, members] of current) {
      for (const shown of shownKeys) if (previous.has(shown) && overlap(previous.get(shown), members) * 2 >= previous.get(shown).length) { next.add(key); break; }
    }
    shownKeys = next;
  };
  const snapshot = (step, current) => {
    const due = [...current].filter(([, members]) => meetsThreshold(members.map(id => records.get(id)), step.day)).map(([key]) => key);
    steps.push({ ...step, due, groups: Object.fromEntries(current), primary: strategy.primaryGroups ? Object.fromEntries(strategy.primaryGroups()) : undefined });
    previous = current;
  };

  for (const [index, turn] of turns.entries()) {
    const decided = recorder.get(turn.turn_id);
    const record = intake === "gold" ? ["new_work", "one_off"].includes(turn.label.kind) : decided.decision === "record";
    if (record) {
      const entry = {
        id: `R${records.size + 1}`, turn_id: turn.turn_id, chat_id: turn.chat_id, day: turn.day, order: turn.order,
        summary: decided.summary, keywords: decided.keywords, label: turn.label
      };
      records.set(entry.id, entry);
      await strategy.onRecord(entry, ctxBase);
      const current = membership();
      carryShown(current);
      let shown = null;
      for (const key of strategy.keysOf(entry.id)) {
        if (shownKeys.has(key)) continue;
        if (meetsThreshold((current.get(key) ?? []).map(id => records.get(id)), turn.day)) {
          shownKeys.add(key);
          shown = { key, members: [...current.get(key)], skill_id: strategy.skillOf?.(key) ?? null };
          break;
        }
      }
      snapshot({ via: "in_turn", turn_id: turn.turn_id, order: turn.order, day: turn.day, record_id: entry.id, keys: strategy.keysOf(entry.id), shown }, current);
    }
    const lastOfDay = index === turns.length - 1 || turns[index + 1].day !== turn.day;
    if (lastOfDay) {
      const before = calls.length;
      await strategy.endOfDay(turn.day, ctxBase);
      if (calls.length > before || index === turns.length - 1) {
        const current = membership();
        carryShown(current);
        snapshot({ via: "batch", turn_id: turn.turn_id, order: turn.order, day: turn.day, record_id: null, keys: [], shown: null }, current);
      }
    }
  }
  return { steps, records: [...records.values()], calls, final: steps.at(-1) ?? { groups: {}, primary: {} } };
}
