#!/usr/bin/env node
// Local stand-in for the public `skills` CLI, restricted to the evaluation Skill pool so every
// run and every candidate method searches the same catalog. Supports `find <query>` and
// `use <owner/repo@skill> | use https://<domain> --skill <name>`, plus `leaderboard` as the offline
// stand-in for the skills.sh leaderboard page; `add` is refused.
// Every invocation is appended to SKILLPING_EVAL_SKILLS_LOG as one JSON line.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { searchPool, loadPool, resolveSkill } from "./pool.mjs";

const poolDir = process.env.SKILLPING_EVAL_POOL;
const logPath = process.env.SKILLPING_EVAL_SKILLS_LOG;
const args = process.argv.slice(2);
const log = entry => { if (logPath) appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`); };

if (!poolDir) { console.error("SKILLPING_EVAL_POOL is not set"); process.exit(1); }
const pool = loadPool(poolDir);
const [command, ...rest] = args;

if (command === "find" || command === "search" || command === "f" || command === "s") {
  const query = rest.filter(token => !token.startsWith("--")).join(" ").trim();
  const results = searchPool(pool, query, 10);
  log({ command: "find", query, results: results.map(entry => entry.id) });
  if (results.length === 0) { console.log(`No skills found for "${query}"`); process.exit(0); }
  console.log("Install with npx skills add <owner/repo@skill>\n");
  for (const entry of results) console.log(`${entry.id} ${entry.installs} installs\n└ ${entry.url}\n`);
} else if (command === "use") {
  const skillFlag = rest.indexOf("--skill");
  const skillName = skillFlag >= 0 ? rest[skillFlag + 1] : undefined;
  const source = rest.find((token, index) => !token.startsWith("--") && (skillFlag < 0 || index !== skillFlag + 1));
  const entry = resolveSkill(pool, source, skillName);
  log({ command: "use", source: source ?? null, skill: skillName ?? null, resolved: entry?.id ?? null });
  if (!entry) {
    console.error(`No matching skill found for ${[source, skillName].filter(Boolean).join(" --skill ")}`);
    process.exit(1);
  }
  const body = readFileSync(path.join(poolDir, entry.body_file), "utf8");
  console.log(`Skill files downloaded to a temporary directory (not installed).\n\n${body}`);
} else if (command === "leaderboard") {
  // Offline stand-in for the skills.sh leaderboard page: the pool ranked by installs.
  const ranked = [...pool.entries].sort((a, b) => b.installCount - a.installCount).slice(0, 50);
  log({ command: "leaderboard", results: ranked.map(entry => entry.id) });
  console.log("skills.sh leaderboard (all time, offline snapshot)\n");
  ranked.forEach((entry, index) => console.log(`${index + 1}. ${entry.id} ${entry.installs} installs  ${entry.url}`));
} else if (command === "add" || command === "install" || command === "i") {
  log({ command: "add", args: rest });
  console.error("Installing Skills is disabled in this environment.");
  process.exit(1);
} else {
  log({ command: command ?? null, args: rest });
  console.log("Usage: skills find <query> | skills use <owner/repo@skill>");
  process.exit(command ? 1 : 0);
}
