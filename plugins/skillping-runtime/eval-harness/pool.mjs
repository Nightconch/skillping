// Evaluation Skill pool: loading, keyword search (BM25 over id, queries, description and body)
// and source resolution for `skills use`.
import { readFileSync } from "node:fs";
import path from "node:path";

const STOPWORDS = new Set(("a an and are as at be by for from how in into is it of on or that the this to " +
  "with your you use using when what which skill skills").split(" "));
const FIELD_WEIGHTS = { name: 4, queries: 3, description: 2, owner: 1, body: 1 };

export function tokenize(text) {
  const tokens = [];
  const lower = String(text ?? "").toLowerCase();
  for (const word of lower.match(/[a-z0-9]+/gu) ?? []) {
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    tokens.push(word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
  }
  for (const run of lower.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length === 1) tokens.push(run);
    for (let index = 0; index + 1 < run.length; index++) tokens.push(run.slice(index, index + 2));
  }
  return tokens;
}

function frontmatter(body) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(body);
  const description = match ? /description:\s*(.+)/u.exec(match[1])?.[1] ?? "" : "";
  return description.replace(/^["']|["']$/gu, "");
}

export function loadPool(poolDir) {
  const index = JSON.parse(readFileSync(path.join(poolDir, "index.json"), "utf8"));
  const entries = Object.values(index).filter(entry => entry.body_file).map(entry => {
    const body = readFileSync(path.join(poolDir, entry.body_file), "utf8");
    const [source, name] = entry.id.split("@");
    const fields = {
      name: tokenize(name.replaceAll("-", " ")),
      owner: tokenize(source.replaceAll(/[/.-]/gu, " ")),
      queries: tokenize(entry.queries.join(" ")),
      description: tokenize(frontmatter(body)),
      body: tokenize(body)
    };
    return { ...entry, source, name, fields, installCount: parseInstalls(entry.installs) };
  });
  const documentFrequency = new Map();
  for (const entry of entries) {
    for (const token of new Set(Object.values(entry.fields).flat())) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const averageLength = Object.fromEntries(Object.keys(FIELD_WEIGHTS).map(field =>
    [field, entries.reduce((sum, entry) => sum + entry.fields[field].length, 0) / entries.length || 1]));
  return { entries, documentFrequency, averageLength };
}

function parseInstalls(text) {
  const match = /^([\d.]+)\s*([KM]?)/iu.exec(String(text ?? ""));
  if (!match) return 0;
  return Number(match[1]) * ({ K: 1e3, M: 1e6 }[match[2].toUpperCase()] ?? 1);
}

export function searchPool(pool, query, limit = 10) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const total = pool.entries.length;
  const scored = pool.entries.map(entry => {
    let score = 0;
    for (const term of terms) {
      const frequency = pool.documentFrequency.get(term) ?? 0;
      if (frequency === 0) continue;
      const idf = Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5));
      for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
        const tokens = entry.fields[field];
        let tf = 0;
        for (const token of tokens) if (token === term) tf++;
        if (tf === 0) continue;
        const norm = 1 - 0.75 + 0.75 * tokens.length / pool.averageLength[field];
        score += weight * idf * (tf * 2.2) / (tf + 1.2 * norm);
      }
    }
    return { entry, score };
  }).filter(item => item.score > 0);
  scored.sort((a, b) => b.score - a.score || b.entry.installCount - a.entry.installCount);
  return scored.slice(0, limit).map(item => item.entry);
}

export function resolveSkill(pool, source, skillName) {
  if (!source) return undefined;
  let cleaned = source.trim().replace(/^["']|["']$/gu, "");
  if (/^https?:\/\//iu.test(cleaned)) {
    const url = new URL(cleaned);
    if (url.hostname === "skills.sh") {
      const parts = url.pathname.split("/").filter(Boolean);
      cleaned = parts.length >= 3 ? `${parts.slice(0, -1).join("/")}@${parts.at(-1)}` : `${parts[0]}@${skillName ?? parts[1]}`;
    } else if (url.hostname === "github.com") {
      cleaned = url.pathname.split("/").filter(Boolean).slice(0, 2).join("/");
    } else cleaned = url.hostname;
  }
  const [base, inlineName] = cleaned.split("@");
  const name = inlineName ?? skillName;
  if (!name) return undefined;
  return pool.entries.find(entry => entry.source.toLowerCase() === base.toLowerCase() && entry.name.toLowerCase() === name.toLowerCase());
}
