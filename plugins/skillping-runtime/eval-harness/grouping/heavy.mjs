// Synthetic heavy users for the stress test: several personas' streams merged into one person over
// the same 30 days. Ids are already unique per persona, so labels carry over unchanged.
export const HEAVY_USERS = {
  H1: ["P01", "P02", "P05", "P06"],
  H2: ["P07", "P08", "P11", "P12"],
  H3: ["P03", "P04", "P09", "P10"]
};

export function mergePersonas(id, sources) {
  const chats = sources.flatMap((persona, rank) => persona.chats.map(chat => ({ chat, rank, first: chat.turns[0].day })))
    .sort((a, b) => a.first - b.first || a.rank - b.rank)
    .map(item => item.chat);
  return {
    persona: { id, role: `heavy user merged from ${sources.map(p => p.persona.id).join("+")}`, language: "mixed" },
    groups: sources.flatMap(persona => persona.groups),
    chats
  };
}
