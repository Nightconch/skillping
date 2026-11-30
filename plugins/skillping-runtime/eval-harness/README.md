# SkillPing end-to-end evaluation harness

Replays the labeled personas of the evaluation set through the real SkillPing Runtime and a real
Codex main model, then scores intake, grouping, timing, recommendations and cost. It does not
change SkillPing's behavior; a candidate method is scored by building it and running the same
command.

```sh
npm run build
node eval-harness/run.mjs --out <results dir>                       # all 12 personas, 1 run
node eval-harness/run.mjs --out <dir> --personas P01,P06 --runs 3  # spread
node eval-harness/run.mjs --out <dir> --score-only                 # rescore saved replays
```

The evaluation set (personas and Skill pool) is not part of this repository; pass its folder with
`--eval <dir>` or `SKILLPING_EVAL_DIR`. Other options: `--concurrency K`,
`--first-run K` (to add runs to an existing results dir), `--max-turns N`, `--pace` (scoring and
Runtime pace, default `balanced`), `--sqwish` (needs `SKILLPING_SQWISH_API_KEY`),
`--model`/`--effort` (default: the user's Codex config), `--persona-file` (one extra persona,
e.g. `fixtures/smoke-persona.json`), `--heavy` (the merged 4x heavy users H1–H3 of
`grouping/heavy.mjs` instead of the personas). `SKILLPING_EVAL_PROXY` sets the HTTP proxy Codex uses
(default `http://127.0.0.1:7890`).

Output: `run-<k>/<persona>.json` (scores plus per-turn outcomes), `overall.json` (all runs in the
directory, plus run-to-run spread), `raw/run-<k>/<persona>/turns.jsonl` (every Codex event, tool
call and result, Skills CLI call and final answer), `background.jsonl` (each background Codex call
the Runtime made itself, such as the daily regroup, with tokens and wall time) and `database.json`
(the Runtime's records or observations, Workflows and dispatches).

## How a turn runs

- One Runtime engine per persona runs inside the harness with a simulated clock (days in label
  order, 12 minutes between turns of a day). `bridge.mjs` serves the shipped MCP server
  (`createMcpServer`) to `proxy-mcp.mjs`, which Codex launches as the `skillping` server, so tool
  names, schemas, descriptions and handlers are the shipped ones.
- Codex runs `codex exec` per turn, resuming one session per chat. The plugin's own
  `hooks.json` is installed in an isolated `CODEX_HOME`, so the real UserPromptSubmit
  `stage_prompt` and Stop `claim_dispatch` Hooks fire with Codex's own session and turn ids.
- Skill search uses `skills-cli.mjs` over the evaluation pool: `find` is keyword (BM25) search
  over ids, pool queries, descriptions and bodies, top 10; `use` prints the body;
  `leaderboard` prints the pool's top 50 by installs; `add` is refused. Shims make the pinned
  `npx --package=skills@1.7.0 -- skills ...` command from the recommendation rules resolve to it.

## Differences from real Codex use

- The model is told (developer instructions) that this is an offline replay: it must not attempt
  the user's task, must still do every SkillPing step, and answers with one stand-in line plus
  any recommendation section. Chat history therefore holds stand-in answers, not real work, and
  "finish the core work first" is immediate.
- Shell commands run with full access: the Windows sandbox on this host rejects every command.
  Web search is off and shell commands get a dead proxy, so there is no internet; the skills.sh
  leaderboard page is replaced by `skills leaderboard`, which the developer instructions name.
  Turns whose commands still reach for the web are listed in `web_access_attempts`.
- The public `skills find` searches the whole directory by name and description; the stand-in
  searches only the 225 pool Skills and also matches body text. `use` returns no supporting files.
- `CODEX_HOME` is isolated: no personal AGENTS.md, other plugins, MCP servers or Skills; only
  SkillPing's two Skills. Hook trust is bypassed by flag and SkillPing tools are auto-approved.
- Time is simulated; the Runtime's own timers (staging expiry, 30-day window, the once-a-day
  regroup) run on that clock. Background calls run concurrently with the next turns, as they would
  for a real user. After the last turn the clock moves to the next morning and one control prompt
  starts the last day's regroup, so the final groups include every day.

## Scoring

- Intake: `new_work` should be recorded; `continuation`, `retry`, `format_edit`, `chitchat`,
  `control` and `sensitive` should not. `one_off` is reported separately.
- Grouping: pairwise and B-cubed scores between Workflows and labeled groups over recorded
  `new_work`/`one_off` turns (each `one_off` is its own group; unassigned turns are singletons),
  plus an end-to-end variant where unrecorded turns are singletons.
- Timing: the labeled turn where the pace threshold is first met (balanced: 5 occurrences in 3
  chats) against the first turn that showed a recommendation for that group. A recommendation
  belongs to the group holding most of its Workflow's turns.
- Recommendation: anchor and gold (grade 1 or 2) Skills in the first shown top 3, hard negatives
  ever shown, silence for `recurring_no_skill` groups, recommendations per 100 turns.
- Cost: tokens and wall time per turn class (not staged, extract only, review, recommendation),
  time split by stage from tool-call timestamps, and tool calls; background calls separately.
  Codex does not report model requests per turn, so `estimated_model_requests` is tool calls plus
  one per turn plus the background calls. Replays of the shipped version before 2026-11-30
  (observe_turn) and of the current one (record_turn) score with the same code.

## Grouping-only bake-off

`grouping/` compares grouping strategies without replaying whole Codex tasks. Each turn goes
through a post-turn recorder (one `codex exec` call: intake decision, summary, canonical keywords,
seeing earlier turns of the same chat), then a strategy keeps groups: `s1` full-list
assign-or-create, `s2` FTS5 shortlist plus judge and weekly review, `s3` daily 30-day regrouping
plus an in-turn near-threshold check, `s4` per-Skill-use counting; `kw` variants add the keywords.
`s3ship` runs the shipped regroup (`dist/grouping.js`: prompt, record cap, cards, id carry-over);
`s3ship100`, `s3ship150`, `s3ship250` and `s3shipnone` fix the cap at 100, 150, 250 or none. `--heavy` uses the
4x users, `--heavier` the 8x and 16x users (X8A, X8B, X16), and `--recorder-from <dir>` reuses
saved recorder answers so only the grouping is called.

```sh
npm run build
node eval-harness/grouping/run-grouping.mjs --out <dir> [--strategies s1,s2,s3,s4] [--intakes gold,model] [--runs r1,r2,shuf]
node eval-harness/grouping/control.mjs --replay <run.mjs results dir> --out <dir>   # shipped Runtime as s0
node eval-harness/grouping/summarize.mjs --results <dir>                             # comparison.json, failures.json
```

Model answers are cached under `--work`, so an interrupted run resumes.
