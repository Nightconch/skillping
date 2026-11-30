// Pure grouping logic shared by the Runtime and the offline simulator: record lines, group cards,
// the daily regroup prompt with its record cap, answer cleanup and id carry-over by overlap.
import { z } from "zod";

/**
 * Most records one regroup call sees; older records keep their group and appear through cards.
 * Tuned on 8x and 16x users (eval-harness/grouping, 2026-11-30): 250 keeps the uncapped accuracy
 * while bounding each call to about 15k input tokens; 150 and 100 lost accuracy.
 */
export const REGROUP_RECORD_CAP = 250;
/** Most earlier-group cards one regroup call sees. */
export const REGROUP_CARD_CAP = 50;
/** Most groups shown in one in-turn near-threshold check. */
export const NEAR_CHECK_GROUP_CAP = 5;
const CARD_EXAMPLES = 3;

export const workSummarySchema = z.strictObject({
  goal: z.string().trim().min(3).max(300).describe("What the work achieves, generalised (no names, private details, paths or quotes)."),
  method: z.string().trim().min(3).max(400).describe("The reusable way it is done: key steps or decision rules."),
  output: z.string().trim().min(3).max(200).describe("What the work produces."),
  conditions: z.string().trim().max(300).describe("Inputs and required conditions or constraints; empty when none.")
});
export type WorkSummary = z.infer<typeof workSummarySchema>;

export type GroupRecord = { id: number; day: string; chat: string; summary: WorkSummary; workflowId: number | null };
export type Group = { id: number; name: string; definition: string; members: number[] };
export type GroupCard = { id: number; name: string; definition: string; size: number; examples: WorkSummary[] };

export const GROUPING_RULES = [
  "Same group = the same reusable piece of work: the same kind of goal, done with the same method, producing the same kind of output.",
  "Put requests together even when they are worded very differently, come from different chats or projects, are short and only clear from context, or mix languages.",
  "Keep requests apart when they share a topic, a file type or a project but the method or the goal differs (for example explaining why a query is slow vs rewriting it and benchmarking).",
  "One-time tasks that are unlikely to recur may stay alone."
].join("\n");

const sentence = (value: string) => /[.!?。！？]$/u.test(value.trim()) ? value.trim() : `${value.trim()}.`;
export const summaryText = (summary: WorkSummary) => [summary.goal, summary.method && `Method: ${summary.method}`,
  summary.output && `Output: ${summary.output}`, summary.conditions && `Needs: ${summary.conditions}`].filter(Boolean).map(sentence).join(" ");

export const recordLine = (record: GroupRecord) => `R${record.id} (${record.day}, chat ${record.chat}): ${summaryText(record.summary)}`;

export function cardText(card: GroupCard) {
  return [`- G${card.id} "${card.name}" (${card.size} records)`, `  includes: ${card.definition}`,
    ...card.examples.map(example => `  e.g. ${summaryText(example)}`)].join("\n");
}

/** First and latest examples, as the bake-off cards showed them. */
export function cardExamples<T>(members: T[], examples = CARD_EXAMPLES): T[] {
  if (members.length <= examples) return [...members];
  return [members[0]!, ...members.slice(-(examples - 1))];
}

export type RegroupInput = { records: GroupRecord[]; cards: GroupCard[]; capped: boolean };

/**
 * Chooses what one regroup sees: every record of the window, or the most recent `cap` of them plus
 * cards of groups whose records are all older (those records keep their group).
 * `records` must be sorted oldest first; `groups` describes the current membership.
 */
export function selectRegroupInput(records: GroupRecord[], groups: Map<number, GroupCard>, cap = REGROUP_RECORD_CAP, cardCap = REGROUP_CARD_CAP): RegroupInput {
  if (records.length <= cap) return { records, cards: [], capped: false };
  const recent = records.slice(-cap);
  const recentGroups = new Set(recent.map(record => record.workflowId).filter(id => id !== null));
  const olderGroups = new Set(records.slice(0, -cap).map(record => record.workflowId).filter(id => id !== null));
  const cards = [...olderGroups].filter(id => !recentGroups.has(id) && groups.has(id)).map(id => groups.get(id)!)
    .sort((a, b) => b.size - a.size || b.id - a.id).slice(0, cardCap);
  return { records: recent, cards, capped: true };
}

export function regroupPrompt(input: RegroupInput, windowDays: number) {
  const span = `${windowDays} days`;
  const scope = input.capped
    ? `Below are the ${input.records.length} most recent records of the last ${span}; each record is one independent piece of work. Group them.`
    : `Below are all records of the last ${span}; each record is one independent piece of work. Group them.`;
  const cards = input.cards.length
    ? `Earlier groups whose records are all older than these (set "card" to an earlier group's id when one of your groups is the same work, so it continues that group):\n${input.cards.map(cardText).join("\n")}`
    : "";
  return [
    `You group one person's repeated work with their coding agent. ${scope}`,
    GROUPING_RULES,
    "A record may stay ungrouped. Every record appears in at most one group.",
    cards,
    `Records:\n${input.records.map(recordLine).join("\n")}`,
    `Answer JSON: {"groups": [{"card": ${input.cards.length ? "\"earlier group id such as G12, or null\"" : "null"}, "name": "...", "definition": "what the group includes and what it does not", "members": ["R.."]}]}`
  ].filter(Boolean).join("\n\n");
}

export const REGROUP_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["groups"],
  properties: {
    groups: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["card", "name", "definition", "members"],
        properties: {
          card: { type: ["string", "null"] },
          name: { type: "string" },
          definition: { type: "string" },
          members: { type: "array", items: { type: "string" } }
        }
      }
    }
  }
} as const;

export type RegroupGroup = { card: number | null; name: string; definition: string; members: number[] };

const parseRef = (prefix: "R" | "G", value: unknown) => {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  const match = typeof value === "string" ? new RegExp(`^${prefix}?(\\d{1,15})$`, "u").exec(value.trim()) : null;
  return match ? Number(match[1]) : null;
};

/** Keeps only valid ids: unknown records and cards are dropped, a record or card used twice keeps its first use. */
export function sanitizeRegroup(answer: unknown, recordIds: Iterable<number>, cardIds: Iterable<number>): RegroupGroup[] {
  const records = new Set(recordIds), cards = new Set(cardIds), placed = new Set<number>(), cardsUsed = new Set<number>();
  const groups = (answer as { groups?: unknown })?.groups;
  if (!Array.isArray(groups)) throw new Error("REGROUP_ANSWER_INVALID");
  const result: RegroupGroup[] = [];
  for (const raw of groups) {
    const value = raw as { card?: unknown; name?: unknown; definition?: unknown; members?: unknown };
    const members = (Array.isArray(value.members) ? value.members : []).map(member => parseRef("R", member))
      .filter((id): id is number => id !== null && records.has(id) && !placed.has(id));
    if (!members.length) continue;
    for (const id of members) placed.add(id);
    const card = parseRef("G", value.card);
    const usable = card !== null && cards.has(card) && !cardsUsed.has(card) ? card : null;
    if (usable !== null) cardsUsed.add(usable);
    result.push({ card: usable, name: String(value.name ?? "").trim().slice(0, 120) || "Repeated work",
      definition: String(value.definition ?? "").trim().slice(0, 600), members: [...new Set(members)] });
  }
  return result;
}

/**
 * Stable ids: a fresh group continues the card it names, otherwise the old group it shares most
 * records with; each old id is used once. Returns the old id per fresh group, or null for a new one.
 */
export function carryOverIds(old: Map<number, number[]>, fresh: RegroupGroup[]): Array<number | null> {
  const ids: Array<number | null> = fresh.map(() => null);
  const taken = new Set<number>();
  fresh.forEach((group, index) => {
    if (group.card !== null && !taken.has(group.card)) { ids[index] = group.card; taken.add(group.card); }
  });
  const claims: Array<{ index: number; id: number; shared: number }> = [];
  fresh.forEach((group, index) => {
    const members = new Set(group.members);
    for (const [id, oldMembers] of old) {
      const shared = oldMembers.filter(member => members.has(member)).length;
      if (shared) claims.push({ index, id, shared });
    }
  });
  claims.sort((a, b) => b.shared - a.shared || a.index - b.index || a.id - b.id);
  for (const claim of claims) if (ids[claim.index] === null && !taken.has(claim.id)) { ids[claim.index] = claim.id; taken.add(claim.id); }
  return ids;
}

/** Old groups whose restrictions a fresh group inherits: it holds at least half of their regrouped records. */
export function inheritedFrom(old: Map<number, number[]>, members: number[]) {
  const set = new Set(members);
  return [...old].filter(([, oldMembers]) => oldMembers.length > 0 &&
    oldMembers.filter(member => set.has(member)).length * 2 >= oldMembers.length).map(([id]) => id);
}

export function nearCheckText(cards: GroupCard[]) {
  return [
    "SkillPing check: is the work you just recorded the same reusable work as one of these groups of the user's earlier work?",
    GROUPING_RULES,
    cards.map(cardText).join("\n"),
    "Call record_turn again with the same session_id and turn_id and belongs_to set to that group's number (for G12 use 12), or belongs_to: null when none is the same work."
  ].join("\n\n");
}
