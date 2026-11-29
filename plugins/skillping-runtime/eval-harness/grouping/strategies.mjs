// The candidate grouping strategies. Each keeps its own state and exposes:
//   onRecord(record, ctx)   in-turn work right after the recorder stored a record
//   endOfDay(day, ctx)      periodic work once the simulated day is over
//   groups()                Map<key, recordId[]> (current membership)
//   keysOf(recordId)        keys a record counts toward (usually 0 or 1)
// ctx: { call(kind, phase, prompt, validate), records: Map, isShown(key), lastDay }
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { tokenize, searchPool } from "../pool.mjs";
import { GROUPING_RULES, PACE, groupCard, meetsThreshold, recordLine } from "./common.mjs";

const REWRITE_EVERY = 3;
const MERGE_AFTER_NEW = 3;
const PENDING_SHOWN = 12;

const isId = (set, id) => typeof id === "string" && set.has(id);

/** Group list shared by strategies 1 and 2: named groups with evolving definitions plus pending records. */
class GroupBook {
  constructor() { this.groups = new Map(); this.pending = []; this.next = 1; }
  create({ name, definition, not_this }, members, day) {
    const id = `G${this.next++}`;
    this.groups.set(id, { id, name: String(name ?? id).slice(0, 80), definition: String(definition ?? ""), not_this: String(not_this ?? ""), members: [], adds: 0, created: day });
    for (const member of members) this.add(id, member, false);
    return id;
  }
  add(id, recordId, counts = true) {
    this.pending = this.pending.filter(p => p !== recordId);
    for (const group of this.groups.values()) group.members = group.members.filter(m => m !== recordId);
    const group = this.groups.get(id);
    group.members.push(recordId);
    if (counts) group.adds++;
  }
  merge(into, from) {
    if (into === from || !this.groups.has(into) || !this.groups.has(from)) return;
    const target = this.groups.get(into);
    target.members.push(...this.groups.get(from).members);
    target.adds = REWRITE_EVERY;
    this.groups.delete(from);
  }
  membership() { return new Map([...this.groups.values()].filter(g => g.members.length).map(g => [g.id, [...g.members]])); }
  keyOf(recordId) { for (const group of this.groups.values()) if (group.members.includes(recordId)) return group.id; return null; }
  cards(records, keywords, ids = [...this.groups.keys()]) {
    return ids.map(id => groupCard(this.groups.get(id), records, { keywords })).join("\n");
  }
  recentPending(records, day) { return this.pending.filter(id => records.get(id).day > day - PACE.window_days).slice(-PENDING_SHOWN); }
}

const ASSIGN_FORMAT = "Answer JSON, one of: {\"action\": \"assign\", \"group_id\": \"G..\"} | {\"action\": \"new\", \"name\": \"short name\", \"definition\": \"what this group includes: goal, method, output\", \"not_this\": \"similar work that does not belong\", \"with_pending\": [\"R..\" pending records that are the same work, or empty]} | {\"action\": \"pending\"} (only when you cannot tell yet).";

function validateAssign(book, pendingIds) {
  return value => {
    if (value.action === "assign") return isId(new Set(book.groups.keys()), value.group_id) ? null : `group_id must be one of ${[...book.groups.keys()].join(", ") || "(none: there are no groups yet)"}`;
    if (value.action === "new") {
      if (!value.name || !value.definition) return "new needs name and definition";
      const bad = (value.with_pending ?? []).filter(id => !pendingIds.has(id));
      return bad.length ? `with_pending may only list ${[...pendingIds].join(", ") || "(none)"}` : null;
    }
    return value.action === "pending" ? null : "action must be assign, new or pending";
  };
}

function applyAssign(book, value, record, day) {
  if (value.action === "assign") { book.add(value.group_id, record.id); return "assign"; }
  if (value.action === "new") { const id = book.create(value, [...new Set(value.with_pending ?? [])], day); book.add(id, record.id, false); return "new"; }
  book.pending.push(record.id);
  return "pending";
}

async function rewriteDefinitions(book, ctx, keywords) {
  for (const group of book.groups.values()) {
    if (group.adds < REWRITE_EVERY) continue;
    group.adds = 0;
    const neighbours = [...book.groups.values()].filter(g => g.id !== group.id).map(g => `${g.id} "${g.name}": ${g.definition}`).join("\n") || "(none)";
    const members = group.members.slice(-10).map(id => recordLine(ctx.records.get(id), { keywords })).join("\n");
    const prompt = [
      "You maintain one group of a person's repeated work. Rewrite the group's name and definition so they describe what all its records share (goal, method, output) in general terms, and write a \"not this\" boundary that names similar work belonging elsewhere.",
      GROUPING_RULES,
      `Group ${group.id} "${group.name}". Current definition: ${group.definition}. Current not-this: ${group.not_this || "(none)"}`,
      `Its records:\n${members}`,
      `Other groups:\n${neighbours}`,
      "Answer JSON: {\"name\": \"...\", \"definition\": \"...\", \"not_this\": \"...\"}"
    ].join("\n\n");
    const { value } = await ctx.call("rewrite", "periodic", prompt, v => v.name && v.definition ? null : "name and definition required");
    Object.assign(group, { name: String(value.name).slice(0, 80), definition: String(value.definition), not_this: String(value.not_this ?? "") });
  }
}

/** Merge pass over the whole list (strategy 1) or weekly review (strategy 2). */
async function reviewPass(book, ctx, { keywords, kind, day, focus }) {
  const pending = book.recentPending(ctx.records, day);
  if (book.groups.size === 0 && pending.length < 2) return;
  const groupIds = new Set(book.groups.keys()), pendingIds = new Set(pending);
  const prompt = [
    "You review the groups of one person's repeated work. Find groups that are really the same work and should be merged, and place pending records that clearly belong to a group or together form a new group.",
    GROUPING_RULES,
    "Do not merge groups that only share a topic or file type. Leave records pending when unsure.",
    `Groups:\n${book.cards(ctx.records, keywords) || "(none)"}`,
    focus ? `Suspected splits to check first: ${focus}` : "",
    `Pending records:\n${pending.map(id => recordLine(ctx.records.get(id), { keywords })).join("\n") || "(none)"}`,
    "Answer JSON: {\"merges\": [{\"into\": \"G..\", \"from\": [\"G..\"]}], \"assign_pending\": [{\"record\": \"R..\", \"group_id\": \"G..\"}], \"new_groups\": [{\"name\": \"...\", \"definition\": \"...\", \"not_this\": \"...\", \"members\": [\"R..\" at least 2 pending records]}]}. Use empty lists when nothing changes."
  ].filter(Boolean).join("\n\n");
  const validate = value => {
    for (const merge of value.merges ?? []) if (!groupIds.has(merge.into) || !(merge.from ?? []).every(id => groupIds.has(id))) return "merges must use existing group ids";
    for (const row of value.assign_pending ?? []) if (!pendingIds.has(row.record) || !groupIds.has(row.group_id)) return "assign_pending must use pending record ids and group ids";
    for (const group of value.new_groups ?? []) if (!(group.members ?? []).every(id => pendingIds.has(id))) return "new_groups members must be pending record ids";
    return null;
  };
  const { value } = await ctx.call(kind, "periodic", prompt, validate);
  const used = new Set();
  for (const merge of value.merges ?? []) for (const from of merge.from ?? []) if (book.groups.has(merge.into)) book.merge(merge.into, from);
  for (const row of value.assign_pending ?? []) if (book.groups.has(row.group_id) && !used.has(row.record)) { book.add(row.group_id, row.record); used.add(row.record); }
  for (const group of value.new_groups ?? []) {
    const members = (group.members ?? []).filter(id => !used.has(id));
    if (members.length >= 2) { book.create(group, members, day); members.forEach(id => used.add(id)); }
  }
}

/** Strategy 1: full-list assign-or-create, periodic definition rewrite, merge pass. */
export function fullList({ keywords }) {
  const book = new GroupBook();
  let newSinceMerge = 0;
  return {
    name: keywords ? "s1-fulllist-kw" : "s1-fulllist",
    async onRecord(record, ctx) {
      const pending = book.recentPending(ctx.records, record.day);
      const prompt = [
        "You group one person's repeated work with their coding agent. Each record is one independent piece of work. Decide where the new record belongs.",
        GROUPING_RULES,
        "Prefer an existing group whenever the new record is the same work; open a new group only for work no group covers. If the new record is the same work as pending records, open a new group with them.",
        `All groups of this person:\n${book.cards(ctx.records, keywords) || "(none yet)"}`,
        `Pending records:\n${pending.map(id => recordLine(ctx.records.get(id), { keywords })).join("\n") || "(none)"}`,
        `New record:\n${recordLine(record, { keywords })}`,
        ASSIGN_FORMAT
      ].join("\n\n");
      const { value } = await ctx.call("assign", "turn", prompt, validateAssign(book, new Set(pending)));
      if (applyAssign(book, value, record, record.day) === "new") newSinceMerge++;
    },
    async endOfDay(day, ctx) {
      await rewriteDefinitions(book, ctx, keywords);
      if (newSinceMerge >= MERGE_AFTER_NEW) { newSinceMerge = 0; await reviewPass(book, ctx, { keywords, kind: "merge", day }); }
    },
    groups: () => book.membership(),
    keysOf: id => [book.keyOf(id)].filter(Boolean)
  };
}

const ftsText = (record, keywords) => tokenize(`${record.summary} ${keywords ? record.keywords.join(" ").replaceAll(/[:-]/gu, " ") : ""}`).join(" ");
const ftsQuery = tokens => [...new Set(tokens)].map(t => `"${t.replaceAll("\"", "")}"`).join(" OR ");

/** Strategy 2: FTS5/BM25 shortlist over stored records, one expansion, model judge, weekly review. */
export function shortlist({ keywords }) {
  const book = new GroupBook();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE VIRTUAL TABLE recs USING fts5(rid UNINDEXED, body)");
  const insert = db.prepare("INSERT INTO recs(rid, body) VALUES (?, ?)");
  const search = db.prepare("SELECT rid, body, bm25(recs) AS score FROM recs WHERE recs MATCH ? ORDER BY score LIMIT ?");
  const find = (tokens, limit) => tokens.length ? search.all(ftsQuery(tokens), limit) : [];
  return {
    name: keywords ? "s2-shortlist-kw" : "s2-shortlist",
    async onRecord(record, ctx) {
      const query = ftsText(record, keywords).split(" ").filter(Boolean);
      let hits = find(query, 8);
      if (hits.length) {
        // Expand once with the most frequent new terms of the top hits.
        const counts = new Map();
        for (const hit of hits.slice(0, 3)) for (const token of hit.body.split(" ")) if (!query.includes(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
        const extra = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t);
        const seen = new Set(hits.map(h => h.rid));
        for (const hit of find([...query, ...extra], 10)) if (!seen.has(hit.rid)) { hits.push(hit); seen.add(hit.rid); }
      }
      hits = hits.filter(hit => ctx.records.get(hit.rid).day > record.day - PACE.window_days);
      const groupIds = [...new Set(hits.map(hit => book.keyOf(hit.rid)).filter(Boolean))].slice(0, 5);
      const pendingHits = hits.map(hit => hit.rid).filter(id => book.pending.includes(id)).slice(0, 5);
      insert.run(record.id, ftsText(record, keywords));
      if (!groupIds.length && !pendingHits.length) { book.pending.push(record.id); return; }
      const prompt = [
        "You group one person's repeated work with their coding agent. Each record is one independent piece of work. A keyword search found the earlier records most similar to the new one; decide where the new record belongs.",
        GROUPING_RULES,
        "Choose a candidate group only if the new record is the same work; open a new group if it is the same work as some pending records; otherwise keep it pending.",
        `Candidate groups:\n${book.cards(ctx.records, keywords, groupIds) || "(none)"}`,
        `Similar pending records:\n${pendingHits.map(id => recordLine(ctx.records.get(id), { keywords })).join("\n") || "(none)"}`,
        `New record:\n${recordLine(record, { keywords })}`,
        ASSIGN_FORMAT
      ].join("\n\n");
      const restricted = { groups: new Map(groupIds.map(id => [id, book.groups.get(id)])) };
      const { value } = await ctx.call("judge", "turn", prompt, validateAssign(restricted, new Set(pendingHits)));
      applyAssign(book, value, record, record.day);
    },
    async endOfDay(day, ctx) {
      if (day % 7 !== 0) return;
      // Suspected splits: groups whose text finds another group's records first.
      const pairs = [];
      for (const group of book.groups.values()) {
        const tokens = tokenize(`${group.name} ${group.definition}`);
        const top = find(tokens, 5).map(hit => book.keyOf(hit.rid)).filter(id => id && id !== group.id);
        if (top.length) pairs.push(`${group.id}~${top[0]}`);
      }
      await rewriteDefinitions(book, ctx, keywords);
      await reviewPass(book, ctx, { keywords, kind: "weekly_review", day, focus: [...new Set(pairs)].join(", ") });
    },
    groups: () => book.membership(),
    keysOf: id => [book.keyOf(id)].filter(Boolean)
  };
}

/**
 * Strategy 3: daily regrouping of the last `windowDays` days, plus an in-turn check for groups one
 * record short. With `cards`, the regroup also sees groups that have no record in the regroup window
 * (but one inside the counting window) and may attach new records to them. With `keepUngrouped`, a
 * record the regroup leaves out keeps its previous group.
 */
export function dailyRegroup({ windowDays = PACE.window_days, cards = false, keepUngrouped = false } = {}) {
  let groups = new Map(); // id -> { id, name, definition, members }
  let next = 1;
  const today = [];
  const keyOf = id => { for (const group of groups.values()) if (group.members.includes(id)) return group.id; return null; };
  return {
    name: `s3-daily-${windowDays}d${cards ? "-cards" : ""}${keepUngrouped ? "-keep" : ""}`,
    async onRecord(record, ctx) {
      today.push(record.id);
      const near = [...groups.values()].filter(group => !ctx.isShown(group.id) &&
        meetsThreshold([...group.members, record.id].map(id => ctx.records.get(id)), record.day));
      if (!near.length) return;
      const prompt = [
        "You check whether a person's new piece of work belongs to one of their existing groups of repeated work.",
        GROUPING_RULES,
        `Groups:\n${near.map(group => groupCard(group, ctx.records, { keywords: false })).join("\n")}`,
        `New record:\n${recordLine(record, { keywords: false })}`,
        "Answer JSON: {\"group_id\": \"G.. if the new record is the same work as that group, else null\"}"
      ].join("\n\n");
      const ids = new Set(near.map(g => g.id));
      const { value } = await ctx.call("near_threshold_check", "turn", prompt, v => v.group_id === null || ids.has(v.group_id) ? null : `group_id must be null or one of ${[...ids].join(", ")}`);
      if (value.group_id) groups.get(value.group_id).members.push(record.id);
    },
    async endOfDay(day, ctx) {
      if (!today.length) return;
      today.length = 0;
      const window = [...ctx.records.values()].filter(record => record.day > day - windowDays);
      const windowIds = new Set(window.map(r => r.id));
      const shownCards = cards ? [...groups.values()].filter(group => !group.members.some(id => windowIds.has(id)) &&
        group.members.some(id => ctx.records.get(id).day > day - PACE.window_days)) : [];
      const cardIds = new Set(shownCards.map(g => g.id));
      const span = `${windowDays} days`;
      // Regroup the window from scratch (no anchoring on yesterday's groups); ids carry over in code.
      const prompt = [
        `You group one person's repeated work with their coding agent. Below are all records of the last ${span}; each record is one independent piece of work. Group them.`,
        GROUPING_RULES,
        "A record may stay ungrouped. Every record appears in at most one group.",
        shownCards.length ? `Earlier groups with no record in these ${span} (set "card" to an earlier group's id when one of your groups is the same work, so it continues that group):\n${shownCards.map(group => groupCard(group, ctx.records, { keywords: false, examples: 2 })).join("\n")}` : "",
        `Records:\n${window.map(record => recordLine(record, { keywords: false })).join("\n")}`,
        shownCards.length
          ? "Answer JSON: {\"groups\": [{\"card\": \"earlier group id or null\", \"name\": \"...\", \"definition\": \"what the group includes and what it does not\", \"members\": [\"R..\"]}]}"
          : "Answer JSON: {\"groups\": [{\"name\": \"...\", \"definition\": \"what the group includes and what it does not\", \"members\": [\"R..\"]}]}"
      ].filter(Boolean).join("\n\n");
      const validate = value => {
        if (!Array.isArray(value.groups)) return "groups list required";
        const seen = new Set(), cardsUsed = new Set();
        for (const group of value.groups) {
          if (group.card && !cardIds.has(group.card)) return `card must be null or one of ${[...cardIds].join(", ")}`;
          if (group.card && cardsUsed.has(group.card)) return `card ${group.card} used twice`;
          if (group.card) cardsUsed.add(group.card);
        }
        for (const group of value.groups) for (const id of group.members ?? []) {
          if (!windowIds.has(id)) return `unknown record ${id}`;
          if (seen.has(id)) return `record ${id} appears twice`;
          seen.add(id);
        }
        return null;
      };
      const { value } = await ctx.call("daily_regroup", "periodic", prompt, validate, undefined, { window_records: window.length, cards: shownCards.length });
      const updated = new Map();
      // Records outside the window keep their last group.
      for (const group of groups.values()) {
        const old = group.members.filter(id => !windowIds.has(id));
        if (old.length) updated.set(group.id, { ...group, members: old });
      }
      // Stable ids: a new group takes the id of the old group it shares most records with (each old id once).
      const fresh = value.groups.filter(group => (group.members ?? []).length);
      const claims = [];
      fresh.forEach((group, index) => {
        for (const old of groups.values()) {
          const shared = group.members.filter(id => old.members.includes(id)).length;
          if (shared) claims.push({ index, id: old.id, shared });
        }
      });
      claims.sort((a, b) => b.shared - a.shared);
      const idOf = new Map(), taken = new Set();
      fresh.forEach((group, index) => { if (group.card && cardIds.has(group.card) && !taken.has(group.card)) { idOf.set(index, group.card); taken.add(group.card); } });
      for (const claim of claims) if (!idOf.has(claim.index) && !taken.has(claim.id)) { idOf.set(claim.index, claim.id); taken.add(claim.id); }
      fresh.forEach((group, index) => {
        const id = idOf.get(index) ?? `G${next++}`;
        const target = updated.get(id) ?? { id, members: [] };
        Object.assign(target, { name: String(group.name ?? id), definition: String(group.definition ?? "") });
        target.members.push(...group.members);
        updated.set(id, target);
      });
      if (keepUngrouped) {
        // A record the regroup left out keeps the group it already had, so a group whose other
        // records left a short window does not lose its last member.
        const placed = new Set(fresh.flatMap(group => group.members));
        for (const old of groups.values()) for (const id of old.members) {
          if (!windowIds.has(id) || placed.has(id)) continue;
          const target = updated.get(old.id) ?? updated.set(old.id, { ...old, members: [] }).get(old.id);
          target.members.push(id);
        }
      }
      groups = updated;
    },
    groups: () => new Map([...groups.values()].filter(g => g.members.length).map(g => [g.id, [...g.members]])),
    keysOf: id => [keyOf(id)].filter(Boolean)
  };
}

function skillBrief(entry, poolDir) {
  const body = readFileSync(path.join(poolDir, entry.body_file), "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(body);
  const description = match ? /description:\s*(.+)/u.exec(match[1])?.[1] ?? "" : "";
  const rest = (match ? body.slice(match[0].length) : body).replaceAll(/\s+/gu, " ").trim().slice(0, 700);
  return { description: description.replace(/^["']|["']$/gu, ""), excerpt: rest };
}

/** Strategy 4: count per (Skill, use) found from a pool shortlist instead of per group. */
export function skillUse({ pool, poolDir }) {
  const uses = new Map(); // key -> { key, skill_id, text, members }
  const byRecord = new Map();
  const briefs = new Map();
  return {
    name: "s4-skilluse",
    async onRecord(record, ctx) {
      const candidates = searchPool(pool, record.summary, 6);
      if (!candidates.length) return;
      const blocks = candidates.map(entry => {
        if (!briefs.has(entry.id)) briefs.set(entry.id, skillBrief(entry, poolDir));
        const brief = briefs.get(entry.id);
        const known = [...uses.values()].filter(use => use.skill_id === entry.id).map(use => `    ${use.key}: ${use.text} (${use.members.length} records)`);
        return [`- ${entry.id}`, `  description: ${brief.description}`, `  instructions start: ${brief.excerpt}`,
          known.length ? `  this person's earlier uses of it:\n${known.join("\n")}` : ""].filter(Boolean).join("\n");
      });
      const prompt = [
        "A person did the piece of work below with their coding agent. Decide which of the candidate Skills (instruction packages for the agent) would genuinely help a core step of this work if the agent had used it. A Skill that only touches a side step, or only shares a topic or file type, does not count.",
        "For each Skill that genuinely helps (at most 2, best first), name the use: reuse one of this person's earlier uses of that Skill when it is the same step of the same kind of work, otherwise describe the new use in a short generic phrase. Return an empty list when none genuinely helps.",
        `Work:\n${record.summary}`,
        `Candidate Skills:\n${blocks.join("\n")}`,
        "Answer JSON: {\"uses\": [{\"skill_id\": \"...\", \"use_key\": \"existing use key or null\", \"new_use\": \"short phrase when use_key is null\"}]}"
      ].join("\n\n");
      const ids = new Set(candidates.map(c => c.id));
      const validate = value => {
        if (!Array.isArray(value.uses)) return "uses list required";
        for (const use of value.uses) {
          if (!ids.has(use.skill_id)) return `skill_id must be one of ${[...ids].join(", ")}`;
          if (use.use_key && uses.get(use.use_key)?.skill_id !== use.skill_id) return `use_key ${use.use_key} is not an earlier use of ${use.skill_id}`;
          if (!use.use_key && !use.new_use) return "new_use required when use_key is null";
        }
        return null;
      };
      // Last resort after repeated invalid answers: keep only Skills from the shortlist.
      const sanitize = value => ({ uses: (Array.isArray(value?.uses) ? value.uses : []).filter(use => ids.has(use.skill_id))
        .map(use => use.use_key && uses.get(use.use_key)?.skill_id === use.skill_id ? use : { skill_id: use.skill_id, use_key: null, new_use: use.new_use || use.use_key || "unnamed use" }) });
      const { value } = await ctx.call("skill_use", "turn", prompt, validate, sanitize);
      const keys = [];
      for (const use of value.uses.slice(0, 2)) {
        let key = use.use_key;
        if (!key) { key = `U${uses.size + 1}`; uses.set(key, { key, skill_id: use.skill_id, text: String(use.new_use), members: [] }); }
        if (!keys.includes(key)) { uses.get(key).members.push(record.id); keys.push(key); }
      }
      byRecord.set(record.id, keys);
    },
    async endOfDay() {},
    groups: () => new Map([...uses.values()].map(use => [use.key, [...use.members]])),
    primaryGroups: () => {
      const map = new Map();
      for (const [recordId, keys] of byRecord) {
        if (!keys.length) continue;
        if (!map.has(keys[0])) map.set(keys[0], []);
        map.get(keys[0]).push(recordId);
      }
      return map;
    },
    keysOf: id => byRecord.get(id) ?? [],
    skillOf: key => uses.get(key)?.skill_id ?? null
  };
}

/**
 * The shipped method (src/grouping.ts from dist): daily from-scratch regroup of the 30-day window
 * with the record cap, older records keeping their group and showing as cards, ids carried over by
 * overlap, plus the in-turn check for groups one record short. `cap: Infinity` regroups everything.
 */
export function shippedRegroup({ grouping, cap = grouping.REGROUP_RECORD_CAP }) {
  let groups = new Map(); // id -> { id, name, definition, members: record ids (strings) }
  let next = 1;
  let pending = false;
  const numeric = id => Number(String(id).slice(1));
  const summaryOf = record => ({ goal: record.summary, method: "", output: "", conditions: "" });
  const keyOf = id => { for (const group of groups.values()) if (group.members.includes(id)) return group.id; return null; };
  const card = (group, ctx) => {
    const members = group.members.map(id => ctx.records.get(id)).filter(Boolean);
    return { id: numeric(group.id), name: group.name, definition: group.definition, size: members.length,
      examples: grouping.cardExamples(members).map(summaryOf) };
  };
  return {
    name: `s3-shipped-cap${cap === Infinity ? "none" : cap}`,
    async onRecord(record, ctx) {
      pending = true;
      const near = [...groups.values()].filter(group => !ctx.isShown(group.id) &&
        meetsThreshold([...group.members, record.id].map(id => ctx.records.get(id)), record.day))
        .sort((a, b) => b.members.length - a.members.length || numeric(a.id) - numeric(b.id)).slice(0, grouping.NEAR_CHECK_GROUP_CAP);
      if (!near.length) return;
      const prompt = [
        `Work you just recorded: ${grouping.summaryText(summaryOf(record))}`,
        grouping.nearCheckText(near.map(group => card(group, ctx))),
        "Answer JSON: {\"belongs_to\": group number or null}"
      ].join("\n\n");
      const ids = new Set(near.map(group => numeric(group.id)));
      const { value } = await ctx.call("near_threshold_check", "turn", prompt,
        v => v.belongs_to === null || ids.has(v.belongs_to) ? null : `belongs_to must be null or one of ${[...ids].join(", ")}`);
      if (value.belongs_to !== null) {
        for (const group of groups.values()) group.members = group.members.filter(id => id !== record.id);
        groups.get(`G${value.belongs_to}`).members.push(record.id);
      }
    },
    async endOfDay(day, ctx) {
      if (!pending) return;
      pending = false;
      const window = [...ctx.records.values()].filter(record => record.day > day - PACE.window_days).sort((a, b) => a.order - b.order);
      const records = window.map(record => ({ id: numeric(record.id), day: `day ${record.day}`, chat: record.chat_id,
        summary: summaryOf(record), workflowId: keyOf(record.id) === null ? null : numeric(keyOf(record.id)) }));
      const cards = new Map([...groups.values()].map(group => [numeric(group.id), card(group, ctx)]));
      const input = grouping.selectRegroupInput(records, cards, cap);
      const inputIds = new Set(input.records.map(record => record.id));
      const prompt = grouping.regroupPrompt(input, PACE.window_days);
      const { value } = await ctx.call("daily_regroup", "periodic", prompt, v => Array.isArray(v?.groups) ? null : "groups list required",
        undefined, { window_records: window.length, regrouped_records: input.records.length, cards: input.cards.length });
      const fresh = grouping.sanitizeRegroup(value, inputIds, input.cards.map(c => c.id));
      const membership = new Map();
      for (const record of input.records) if (record.workflowId !== null) membership.set(record.workflowId, [...membership.get(record.workflowId) ?? [], record.id]);
      const ids = grouping.carryOverIds(membership, fresh);
      const updated = new Map();
      // Records outside this regroup keep their group.
      for (const group of groups.values()) {
        const kept = group.members.filter(id => !inputIds.has(numeric(id)));
        if (kept.length) updated.set(group.id, { ...group, members: kept });
      }
      fresh.forEach((group, index) => {
        const id = ids[index] !== null ? `G${ids[index]}` : `G${Math.max(next, ...[...groups.keys()].map(numeric).map(n => n + 1))}`;
        next = Math.max(next, numeric(id) + 1);
        const target = updated.get(id) ?? { id, members: [] };
        Object.assign(target, { name: group.name, definition: group.definition });
        target.members.push(...group.members.map(member => `R${member}`));
        updated.set(id, target);
      });
      groups = updated;
    },
    groups: () => new Map([...groups.values()].filter(g => g.members.length).map(g => [g.id, [...g.members]])),
    keysOf: id => [keyOf(id)].filter(Boolean)
  };
}
