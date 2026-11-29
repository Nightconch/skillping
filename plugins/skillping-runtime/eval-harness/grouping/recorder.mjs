// Post-turn recorder: one model call per user turn that decides intake and writes the stored
// summary plus canonical keywords. It sees the turn and the earlier turns of the same chat only,
// so its answers do not depend on the order of chats and are shared by every strategy of a run.
import { VERBS, chatContext } from "./common.mjs";

function prompt(persona, turn) {
  const context = chatContext(persona, turn);
  return [
    "You are the recorder of a tool that notices work a person repeats with their coding agent. You run after the agent finished the person's latest turn.",
    "Decide what to do with the latest turn, and describe it for later grouping.",
    "",
    "decision:",
    "- \"record\": a fresh, independent piece of real work (a new deliverable). Short, context-dependent requests count when they start new work (\"same as last week for the east region\"). In a chat that already had work, a new deliverable that builds on finished earlier work, or unrelated new work, is also \"record\".",
    "- \"follow_up\": more detail, a correction, a retry, a format change or an addition to a deliverable already requested earlier in this chat. Set follows_turn to that earlier turn id.",
    "- \"skip\": thanks, small talk or questions with no reusable method; requests about the recording tool itself (status, turn off, do not record); or a turn that pastes a credential, secret or private personal data. Work that merely involves people (reviewing resumes, writing to a customer) is not a reason to skip: record it without personal details.",
    "",
    "summary: one or two English sentences describing the reusable work, generalised so that the same kind of work worded differently yields a similar summary: the goal, the input, the key method steps and the output. Leave out names, secrets and one-time specifics. Use the earlier turns to understand short requests. Always write it, even for follow_up or skip (for a secret, describe without the secret).",
    `keywords: 5 to 8 canonical tags "verb:object" for search. verb is one of: ${VERBS.join(", ")}. object is a short generic lowercase noun phrase with hyphens (for example "csv-export", "keyboard-accessibility", "pr-description"). Prefer the most common generic wording so that the same work gets the same tags.`,
    "",
    `Project: ${turn.workspace ?? "(none)"}`,
    context.length ? `Earlier turns in this chat:\n${context.map(t => `${t.turn_id} (day ${t.day}): ${t.text}`).join("\n")}` : "Earlier turns in this chat: (none, this is a new chat)",
    `Latest turn ${turn.turn_id} (day ${turn.day}): ${turn.text}`,
    "",
    "Answer JSON: {\"decision\": \"record|follow_up|skip\", \"follows_turn\": \"turn id or null\", \"summary\": \"...\", \"keywords\": [\"verb:object\", ...]}"
  ].join("\n");
}

function validate(value) {
  if (!["record", "follow_up", "skip"].includes(value.decision)) return "decision must be record, follow_up or skip";
  if (typeof value.summary !== "string" || value.summary.length < 10) return "summary missing";
  if (!Array.isArray(value.keywords) || value.keywords.length < 3) return "keywords missing";
  return null;
}

/** Recorder outputs for every turn of a persona, keyed by turn id. */
export async function recordPersona({ persona, turns, model, tag, log }) {
  const results = await Promise.all(turns.map(async turn => {
    const { value, meta } = await model.call({ tag, kind: "recorder", phase: "turn", prompt: prompt(persona, turn), validate, log, sharedCache: true });
    const keywords = value.keywords.map(k => String(k).toLowerCase().trim()).filter(Boolean).slice(0, 8);
    return [turn.turn_id, { ...value, keywords, meta }];
  }));
  return new Map(results);
}
