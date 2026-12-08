import type { spawn } from "node:child_process";
import { z } from "zod";
import { pauseLengthSchema, recommendationPaceSchema, type RecommendationPace } from "./config.js";
import { workSummarySchema } from "./grouping.js";

export type StagePromptInput = {
  session_id: string;
  turn_id: string;
  prompt: string;
  cwd: string;
  model: string;
};

export type ClaimDispatchInput = {
  session_id: string;
  turn_id: string;
  stop_hook_active: boolean;
};

export const groupCardSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  definition: z.string().trim().max(600)
});
export type GroupCardFields = z.infer<typeof groupCardSchema>;

const turnIds = { session_id: z.string().min(1).describe("Copy from this turn's SkillPing context."), turn_id: z.string().min(1).describe("Copy from this turn's SkillPing context.") };
export const recordTurnSchema = z.union([
  z.strictObject({ ...turnIds, kind: z.literal("record").describe("New independent work, including short requests understood from this chat."), summary: workSummarySchema }),
  z.strictObject({ ...turnIds, kind: z.enum(["follow_up", "skip"]).describe("follow_up: more detail, a fix, retry or format change to work already requested in this chat. skip: no reusable work, SkillPing controls, credentials or secrets."),
    summary: workSummarySchema.optional() }),
  z.strictObject({ ...turnIds,
    belongs_to: z.union([z.number().int().positive(), z.literal("new"), z.null()]).describe("Answer to check_required: the group number this work belongs to, \"new\" when offered, or null."),
    also: z.array(z.union([z.number().int().positive(), z.string().regex(/^R?\d{1,15}$/u)]))
      .transform(items => items.map(item => typeof item === "number" ? item : Number(item.replace("R", "")))).optional()
      .describe("Listed earlier records that are the same work as this one.") })
]);
export type RecordTurnInput = z.infer<typeof recordTurnSchema>;

export type RecordTurnResult =
  | { status: "ignored" }
  | { status: "accepted" }
  | { status: "check_required"; instructions: string }
  | { status: "invalid"; code: "INVALID_INPUT" | "UNKNOWN_TURN" | "PROMPT_EXCERPT" | "PRIVATE_DETAIL" | "UNKNOWN_GROUP"; retry_allowed: boolean; instructions: string }
  | { status: "unavailable"; code: "DB_BUSY" | "DB_CORRUPT" | "DB_UNAVAILABLE"; retry_allowed: false; instructions: string };

export type UserPromptHookResult =
  | Record<string, never>
  | { hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string } };

export type StopHookResult = Record<string, never> | { decision: "block"; reason: string };

export const recommendationUnavailableReasonSchema = z.enum([
  "tools_missing", "guide_unreadable", "lookup_failed", "query_unsafe"
]).describe("Model-reported checked cause: tools_missing only after host tool discovery; guide_unreadable only after a failed guide read; lookup_failed only after required lookup fails or is denied; query_unsafe only when no safe public query can be formed. Do not infer failure from SQL/task execution restrictions or from not having tried.");

export const finishRecommendationSchema = z.discriminatedUnion("status", [
  z.strictObject({
    recommendation_id: z.uuid().describe("Copy the UUID from recommendation_instructions.finish_call.arguments."), status: z.literal("completed"),
    recommendation_count: z.number().int().min(0).max(3).describe("Required only for completed: integer 0–3, counting suitable deduplicated choices including installed Skills."),
  }),
  z.strictObject({
    recommendation_id: z.uuid().describe("Copy the UUID from recommendation_instructions.finish_call.arguments."),
    status: z.literal("unavailable"), unavailable_reason: recommendationUnavailableReasonSchema,
  }),
  z.strictObject({
    recommendation_id: z.uuid().describe("Copy the UUID from recommendation_instructions.finish_call.arguments."),
    status: z.literal("no_improvement").describe("Only after complete bounded discovery and comparison: a Skill actually applied to the core of this work covers it and no candidate adds a concrete improvement. Permanently stops automatic recommendations for this work; never use for failed, incomplete or uncertain checks."),
    baseline_skill: z.string().max(160).regex(/^(?:[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?|[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*)$/)
      .describe("Required only for no_improvement: exact Skill name, plugin-qualified name, or observed owner/repo@skill actually applied to the core task. No paths or source bodies."),
  }),
]);
export type FinishRecommendationInput = z.infer<typeof finishRecommendationSchema>;
export type FinishRecommendationResult =
  | { status: "accepted" | "ignored" }
  | { status: "invalid"; code: "INVALID_INPUT" }
  | { status: "unavailable"; code: "RECOMMENDATION_FINISH_FAILED" };


const switchControlSchema = z.discriminatedUnion("command", [
  z.strictObject({ command: z.literal("status") }),
  z.strictObject({ command: z.literal("help") }),
  z.strictObject({ command: z.literal("set_recommendation_pace"), pace: recommendationPaceSchema }),
  z.strictObject({ command: z.literal("enable_detection") }),
  z.strictObject({ command: z.literal("disable_detection") }),
  z.strictObject({ command: z.literal("enable_recommendations") }),
  z.strictObject({ command: z.literal("disable_recommendations") }),
  z.strictObject({ command: z.enum(["pause_detection", "pause_recommendations"]), ...pauseLengthSchema }),
  z.strictObject({ command: z.literal("retry_unverified_dispatch"), dispatch_id: z.number().int().positive() }),
  z.strictObject({ command: z.literal("import_history"), confirmed: z.boolean() }),
  z.strictObject({ command: z.literal("request_clear"), session_id: z.string().trim().min(1) }),
  z.strictObject({ command: z.literal("confirm_clear"), session_id: z.string().trim().min(1), confirmation_token: z.string().min(1) }),
  z.strictObject({ command: z.literal("skip_turn"), session_id: z.string().min(1), turn_id: z.string().min(1) }),
  z.strictObject({
    command: z.enum(["cooldown_workflow", "suppress_workflow", "invalidate_workflow", "cover_workflow", "reopen_covered_workflow"]),
    session_id: z.string().min(1),
    workflow_id: z.number().int().positive().optional(),
    dispatch_id: z.number().int().positive().optional()
  })
]);

export const controlSchema = switchControlSchema.superRefine((value, context) => {
  if ("workflow_id" in value && value.workflow_id !== undefined && value.dispatch_id !== undefined) {
    context.addIssue({ code: "custom", message: "provide at most one Workflow reference" });
  }
  if ("hours" in value && value.hours !== undefined && value.until !== undefined) {
    context.addIssue({ code: "custom", message: "provide hours or until, not both" });
  }
});

export type ControlInput = z.infer<typeof controlSchema>;

export type ScoutStatus = {
  detection_enabled: boolean;
  recommendation_enabled: boolean;
  /** Local resume time while a timed pause is active, otherwise null. */
  detection_paused_until: string | null;
  recommendation_paused_until: string | null;
  recommendation_pace: RecommendationPace;
  health: { state: "healthy" | "degraded"; codes: import("./config.js").DiagnosticCode[] };
  import_state: "idle" | "running" | "paused" | "completed" | "unavailable";
  counts: {
    records: number;
    groups: number;
    pending: number;
    blocked: number;
    cooldown: number;
    suppressed: number;
    invalidated: number;
  };
};

export type ControlResult = (
  | { status: "confirmation_required"; message: string; confirmation_token: string; expires_at: number }
  | { status: "ok"; message: string; summary?: ScoutStatus; help?: {
    recommendation_pace: RecommendationPace;
    window_days: number;
    paces: Array<{ id: RecommendationPace; label: string; description: string; min_occurrences: number; min_chats: number }>;
  } }
  | { status: "needs_context"; message: string }
  | { status: "unavailable"; code: string; message: string; summary?: ScoutStatus }
) & { onboarding?: "first_use" };

export type EngineDeps = {
  now: () => number;
  pluginRoot: string;
  dataDir: string;
  spawnProcess: typeof spawn;
  fetch?: typeof fetch;
};

export type ScoutEngine = {
  stagePrompt(input: StagePromptInput): Promise<UserPromptHookResult>;
  recordTurn(input: unknown): Promise<RecordTurnResult>;
  claimDispatch(input: ClaimDispatchInput): Promise<StopHookResult>;
  finishRecommendation(input: FinishRecommendationInput): Promise<FinishRecommendationResult>;
  control(input: ControlInput): Promise<ControlResult>;
};
