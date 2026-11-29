// Synthetic heavy users for the stress tests: several personas' streams merged into one person over
// the same 30 days. Ids are unique per persona, so labels carry over unchanged. A source written as
// "P03+15" is a second copy of that persona shifted by 15 days (wrapping inside the 30 days), with
// its ids suffixed "~2": the same person doing the same work twice as often, so the copy keeps the
// labeled groups.
export const HEAVY_USERS = {
  H1: ["P01", "P02", "P05", "P06"],
  H2: ["P07", "P08", "P11", "P12"],
  H3: ["P03", "P04", "P09", "P10"]
};

/** 8x and 16x users for the record-cap test. */
export const HEAVIER_USERS = {
  X8A: [...HEAVY_USERS.H1, ...HEAVY_USERS.H2],
  X8B: [...HEAVY_USERS.H3, ...HEAVY_USERS.H1],
  X16: [...HEAVY_USERS.H1, ...HEAVY_USERS.H2, ...HEAVY_USERS.H3, "P03+15", "P04+15", "P07+15", "P08+15"]
};

export const COPY_SUFFIX = "~2";
const DAYS = 30;

/** A persona shifted by `days` with every id suffixed, so it can join its original in one stream. */
export function shiftedCopy(persona, days) {
  const id = value => value ? `${value}${COPY_SUFFIX}` : value;
  const shift = day => ((day - 1 + days) % DAYS) + 1;
  return {
    persona: { ...persona.persona, id: id(persona.persona.id) },
    groups: [],
    chats: persona.chats.map(chat => ({ ...chat, chat_id: id(chat.chat_id), turns: chat.turns.map(turn => ({ ...turn,
      turn_id: id(turn.turn_id), day: shift(turn.day), label: { ...turn.label, continues: id(turn.label.continues) } })) }))
      // A chat must stay in time order after wrapping: keep the turns that did not wrap.
      .map(chat => ({ ...chat, turns: chat.turns.filter(turn => turn.day >= chat.turns[0].day) }))
  };
}

export function resolveSources(sources, byId) {
  return sources.map(source => {
    const [id, shift] = source.split("+");
    const persona = byId.get(id);
    if (!persona) throw new Error(`unknown persona ${id}`);
    return shift ? shiftedCopy(persona, Number(shift)) : persona;
  });
}

export function mergePersonas(id, sources) {
  const chats = sources.flatMap((persona, rank) => persona.chats.map(chat => ({ chat, rank, first: chat.turns[0]?.day ?? Infinity })))
    .filter(item => item.chat.turns.length)
    .sort((a, b) => a.first - b.first || a.rank - b.rank)
    .map(item => item.chat);
  return {
    persona: { id, role: `heavy user merged from ${sources.map(p => p.persona.id).join("+")}`, language: "mixed" },
    groups: sources.flatMap(persona => persona.groups),
    chats
  };
}
