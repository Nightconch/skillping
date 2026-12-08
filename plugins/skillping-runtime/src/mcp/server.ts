#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createScoutEngine, releaseIdleStorage } from "../engine.js";
import { configureDecisionModel } from "../config.js";
import {
  controlSchema,
  finishRecommendationSchema,
  type FinishRecommendationInput,
  recordTurnSchema,
  type EngineDeps,
  type ScoutEngine
} from "../domain.js";

type JsonObject = Record<string, unknown>;

const stagePromptSchema = {
  session_id: z.string(),
  turn_id: z.string(),
  prompt: z.string(),
  cwd: z.string(),
  model: z.string()
};

const claimDispatchSchema = {
  session_id: z.string(),
  turn_id: z.string(),
  stop_hook_active: z.boolean()
};

export const TOOL_NAMES = [
  "stage_prompt",
  "record_turn",
  "finish_recommendation",
  "claim_dispatch",
  "control"
] as const;

export function toMcpResult(payload: JsonObject) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }]
  };
}

export async function verifyPluginDirectories(pluginRoot: string, dataDir: string) {
  if (!pluginRoot) throw new Error("PLUGIN_ROOT is required");
  if (!dataDir) throw new Error("PLUGIN_DATA is required");

  const resolvedRoot = path.resolve(pluginRoot);
  const resolvedData = path.resolve(dataDir);
  await access(resolvedRoot, constants.R_OK).catch(() => {
    throw new Error("PLUGIN_ROOT is not readable");
  });
  await access(resolvedData, constants.R_OK | constants.W_OK).catch(() => {
    throw new Error("PLUGIN_DATA must exist and be writable");
  });

  const sentinel = path.join(resolvedData, `.scout-write-check-${randomUUID()}`);
  const handle = await open(sentinel, "wx").catch(() => {
    throw new Error("PLUGIN_DATA must exist and be writable");
  });
  await handle.close();
  await unlink(sentinel);
  return { pluginRoot: resolvedRoot, dataDir: resolvedData };
}

export function createHandlers(engine: ScoutEngine) {
  const run = async <T>(work: () => Promise<T>) => {
    try { return await work(); }
    finally { await releaseIdleStorage(engine); }
  };
  return {
    async stage_prompt(input: z.infer<z.ZodObject<typeof stagePromptSchema>>) {
      return run(() => engine.stagePrompt(input));
    },
    async record_turn(input: unknown) {
      return run(async () => {
        const result = await engine.recordTurn(input);
        if (result.status !== "accepted") return result;
        const ids = input as { session_id: string; turn_id: string };
        const dispatch = await engine.claimDispatch({ session_id: ids.session_id, turn_id: ids.turn_id, stop_hook_active: false });
        return dispatch.reason ? { ...result, recommendation_instructions: dispatch.reason } : result;
      });
    },
    async claim_dispatch(input: z.infer<z.ZodObject<typeof claimDispatchSchema>>) {
      return run(async () => {
        // Stop only discards staging/receipts. Recommendations travel in tool results,
        // never a blocking Hook continuation that can replace the original answer.
        await engine.claimDispatch({ ...input, stop_hook_active: true });
        return {};
      });
    },
    async finish_recommendation(input: FinishRecommendationInput) {
      return run(() => engine.finishRecommendation(input));
    },
    async control(input: z.infer<typeof controlSchema>) {
      return run(() => engine.control(input));
    }
  };
}

// The SDK only advertises object-root schemas, so retain each branch's strict fields.
function objectRootSchema(schema: z.ZodType, validateCalls = true) {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" });
  const branches = (json.anyOf ?? json.oneOf)!;
  const properties: Record<string, { anyOf: unknown[] }> = {};
  for (const branch of branches) {
    for (const [name, field] of Object.entries(branch.properties ?? {})) {
      (properties[name] ??= { anyOf: [] }).anyOf.push(field);
    }
  }
  const root = z.looseObject({});
  const metadata = {
    ...json, type: "object" as const, properties,
    required: branches[0]!.required?.filter((name) => branches.every((branch) => branch.required?.includes(name)))
  };
  if (!validateCalls) return root.meta(metadata);
  return root.superRefine((value, context) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) for (const issue of parsed.error.issues) context.addIssue({ ...issue });
  }).meta(metadata);
}

export function createMcpServer(engine: ScoutEngine) {
  const handlers = createHandlers(engine);
  const server = new McpServer({
    name: "skillping-runtime",
    version: "0.2.0"
  });

  server.registerTool("stage_prompt", {
    description: "Hook-only UserPromptSubmit boundary. The host supplies session_id, turn_id, prompt, cwd and model as strings. Do not call manually or invent host values; record_turn uses the IDs supplied by the Hook.",
    inputSchema: stagePromptSchema
  }, async (input) => toMcpResult(await handlers.stage_prompt(input)));

  server.registerTool("record_turn", {
    description: "Call once after finishing the user's request in a turn with SkillPing context, using that context's session_id and turn_id. kind=record (new independent work) needs summary {goal, method, output, conditions}; follow_up and skip need only kind. On check_required, answer with belongs_to (a listed group number, \"new\" when offered, or null) and also (listed earlier records that are the same work). On invalid with retry_allowed:true, correct once as instructed; otherwise continue without SkillPing. Follow recommendation_instructions when present.",
    inputSchema: objectRootSchema(recordTurnSchema, false)
  }, async (input) => toMcpResult(await handlers.record_turn(input)));

  server.registerTool("claim_dispatch", {
    description: "Hook-only Stop cleanup boundary. The host supplies session_id and turn_id as strings and stop_hook_active as a boolean. Do not call manually. Never emits a conversation continuation.",
    inputSchema: claimDispatchSchema
  }, async (input) => toMcpResult(await handlers.claim_dispatch(input)));

  server.registerTool("finish_recommendation", {
    description: "Finish a recommendation request once, after the bounded search in its rules: copy recommendation_id from finish_call and add status completed (recommendation_count 0–3), no_improvement (baseline_skill) or unavailable (unavailable_reason). Only an accepted completed with a count above 0 permits showing recommendations. Do not retry.",
    inputSchema: objectRootSchema(finishRecommendationSchema, false)
  }, async (input) => toMcpResult(await handlers.finish_recommendation(input as FinishRecommendationInput)));

  server.registerTool("control", {
    description: "SkillPing controls: send only fields for the chosen command. status, enable_detection, disable_detection, enable_recommendations and disable_recommendations take command only. pause_detection and pause_recommendations take optional hours (1-720) or until=tomorrow|next_week, never both; with neither the pause lasts until tomorrow. disable_* is a permanent off switch only for plain off requests without time words. help reads the current recommendation pace and conditions without changing settings. set_recommendation_pace requires pace=eager|balanced|cautious. import_history requires confirmed (boolean reflecting user consent). skip_turn requires session_id and turn_id from the current Hook. Workflow feedback requires session_id and optionally a positive integer workflow_id or dispatch_id, never both; the reference must belong to the current Task. Omit both to resolve its unique relevant Workflow; ask the user when needs_context is returned. retry_unverified_dispatch requires a positive integer dispatch_id. request_clear requires session_id and only asks for confirmation; confirm_clear requires that same session_id and the exact unexpired one-use confirmation_token after explicit user confirmation. Never invent identifiers or confirmation.",
    inputSchema: objectRootSchema(controlSchema)
  }, async (input) => toMcpResult(await handlers.control(controlSchema.parse(input))));

  return server;
}

export async function runServer(env = process.env) {
  const directories = await verifyPluginDirectories(env.PLUGIN_ROOT ?? "", env.PLUGIN_DATA ?? "");
  const deps: EngineDeps = {
    now: Date.now,
    pluginRoot: directories.pluginRoot,
    dataDir: directories.dataDir,
    spawnProcess: (await import("node:child_process")).spawn
  };
  await createMcpServer(await createScoutEngine(deps)).connect(new StdioServerTransport());
}

async function configureFromStdin(env = process.env): Promise<void> {
  process.stdin.setEncoding("utf8");
  let key = "";
  for await (const chunk of process.stdin) {
    if (typeof chunk !== "string") throw new Error("CONFIGURE_FAILED");
    key += chunk;
    if (Buffer.byteLength(key, "utf8") > 65_536) throw new Error("CONFIGURE_FAILED");
  }
  if (!key.trim()) {
    process.stdout.write("SKILLPING_KEY_SKIPPED\n");
    return;
  }
  const { dataDir } = await verifyPluginDirectories(env.PLUGIN_ROOT ?? "", env.PLUGIN_DATA ?? "");
  await configureDecisionModel(dataDir, key);
  process.stdout.write("SKILLPING_KEY_CONFIGURED\n");
}

const isEntryPoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  : false;

if (isEntryPoint) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--configure-key") {
    configureFromStdin().catch(() => {
      console.error("SkillPing Key configuration failed: CONFIGURE_FAILED.");
      process.exitCode = 1;
    });
  } else if (args.length > 0) {
    console.error("SkillPing MCP startup failed: INVALID_ARGUMENTS.");
    process.exitCode = 1;
  } else runServer().catch((error) => {
    const message = error instanceof Error && /^(?:PLUGIN_(?:ROOT|DATA).+|CONFIG_[A-Z_]+)$/u.test(error.message)
      ? error.message
      : "STARTUP_FAILED";
    console.error(`SkillPing MCP startup failed: ${message}.`);
    process.exitCode = 1;
  });
}
